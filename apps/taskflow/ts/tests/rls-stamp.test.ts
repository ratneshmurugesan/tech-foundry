import { describe, test, expect, vi, beforeEach, afterEach } from "vitest"
import * as jose from "jose"
import nodeCrypto from "node:crypto"
import { KeyObject } from "node:crypto"
import Fastify from "fastify"
import { doorHook } from "../src/auth"
import { initDb, getDb, getClient } from "../src/db"
import { requestDb } from "../src/identity"
// eslint-disable-next-line import/first
import { jwtVerify as mockVerify } from "jose"

// Mock the one seam that reaches the network: JWKS fetch + signature verify. Mirrors
// auth.test.ts — the door's crypto path is fully stubbed so no external call happens.
vi.mock("jose", async (importOriginal) => {
    const real = await importOriginal<typeof import("jose")>()
    return {
        ...real,
        jwtVerify: vi.fn(),
        createRemoteJWKSet: vi.fn((url: URL | string) => ({ url: url.toString() })),
    }
})

const TENANT = "stub.auth0.com"
const ISS = `https://${TENANT}`
const AUD = "foundry-taskflow-api-aud"

type Ctx = { priv: KeyObject }
let ctx: Ctx

beforeEach(() => {
    vi.mocked(mockVerify).mockReset()
    vi.stubEnv("AUTH0_DOMAIN", TENANT)
    vi.stubEnv("AUTH0_AUDIENCE", AUD)
    const a = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
    ctx = { priv: a.privateKey }
})

afterEach(() => {
    vi.unstubAllEnvs()
})

// Mints a locally-signed RS256 badge that the (mocked) verifier will accept.
async function mintToken(claims: Record<string, unknown>): Promise<string> {
    return new jose.SignJWT(claims as Record<string, string | number>)
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: "test" })
        .sign(ctx.priv)
}

// A fake postgres Sql pool + one dedicated connection. Records every unsafe() call so the
// test can assert the door stamped THIS connection with the badge's sub. `options` is a
// plain object so drizzle's construct() (which mutates parsers/serializers) and
// makeRequestDb's options-clone both run against it.
function makeFakePool() {
    const unsafeCalls: Array<{ sql: string; params: unknown[] }> = []
    const conn: any = {
        // No `options` of its own — makeRequestDb clones them from the pool, exactly as it
        // does for a real reserved connection (postgres's reserve() hands out a bare handler).
        unsafe: (sql: string, params: unknown[] = []) => {
            unsafeCalls.push({ sql, params })
            return Promise.resolve([])
        },
        release: () => Promise.resolve(),
    }
    const pool: any = {
        options: { parsers: {}, serializers: {} },
        reserve: () => Promise.resolve(conn),
    }
    return { pool, conn, unsafeCalls }
}

describe("door RLS stamping — the stamped connection must reach the queries (regression, 2026-12-12)", () => {
    test("getDb() in the route handler resolves to the DEDICATED stamped conn, not the shared pool", async () => {
        const { pool, conn, unsafeCalls } = makeFakePool()
        await initDb(pool)

        const claims = { sub: "auth0|u-1", email: "u@foundry.dev", iss: ISS, aud: AUD, exp: 9e9 }
        const token = await mintToken(claims)
        vi.mocked(mockVerify).mockResolvedValue({ payload: claims as any, protectedHeader: { alg: "RS256", typ: "JWT" } })

        const app = Fastify({ logger: false })
        app.addHook("onRequest", doorHook as never)
        // Mirror server.ts's release hook so the lifecycle is faithful (and rlsConn is exercised).
        app.addHook("onResponse", async (req) => {
            const c = (req as any).rlsConn
            if (c) {
                await c.unsafe("SELECT set_config('app.current_user_id', '', false)")
                c.release()
            }
        })
        app.get("/who", (req, reply) => {
            const resolved = getDb().$client
            reply.send({
                sub: (req as any).user?.sub,
                isDedicatedConn: resolved === conn, // the regression: the stamped conn reached the query
                isSharedPool: resolved === getClient(), // must be FALSE — the unstamped pool
                holderHasDb: requestDb.getStore()?.db != null,
            })
        })

        const res = await app.inject({ method: "GET", url: "/who", headers: { authorization: `Bearer ${token}` } })
        expect(res.statusCode).toBe(200)
        const body = res.json()
        expect(body.sub).toBe("auth0|u-1")
        expect(body.holderHasDb).toBe(true)
        expect(body.isDedicatedConn).toBe(true)
        expect(body.isSharedPool).toBe(false)

        // The door stamped the dedicated conn with the badge's sub (the first unsafe is the
        // stamp; the second is the release-hook clear to '').
        expect(unsafeCalls[0].sql).toContain("set_config('app.current_user_id'")
        expect(unsafeCalls[0].params).toEqual(["auth0|u-1"])
    })

    test("doorless request stamps the DOORLESS sentinel, still on the dedicated conn", async () => {
        const { pool, conn } = makeFakePool()
        await initDb(pool)
        vi.stubEnv("AUTH0_DOMAIN", "") // no tenant => doorless

        const app = Fastify({ logger: false })
        app.addHook("onRequest", doorHook as never)
        app.get("/who", (req, reply) => {
            reply.send({ isDedicatedConn: getDb().$client === conn })
        })

        const res = await app.inject({ method: "GET", url: "/who" })
        expect(res.statusCode).toBe(200)
        expect(res.json().isDedicatedConn).toBe(true)
    })
})

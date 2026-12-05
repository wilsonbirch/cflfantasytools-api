import { createYoga } from 'graphql-yoga'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// GHSA-c3v6-8rgv-m77h: a large document, or many distinct mid-size ones, used to
// exhaust the web VM's heap. Tested over the real http server.

let close: () => Promise<void>
let base = ''

beforeAll(async () => {
    const { server } = await import('~/app')
    server.listen(0)
    await once(server, 'listening')
    close = () => new Promise((resolve) => server.close(() => resolve()))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`
})

afterAll(async () => {
    await close()
})

const post = (query: string) =>
    fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
    })

describe('GraphQL request limits', () => {
    it('rejects an over-cap body with 413 and keeps serving', async () => {
        const res = await post('{a}'.repeat(40_000))
        expect(res.status).toBe(413)

        const ok = await post('{ isUp }')
        expect(ok.status).toBe(200)
        expect(await ok.json()).toEqual({ data: { isUp: true } })
    })

    it('aborts parsing a 2,000-field document and keeps serving', async () => {
        const fields = Array.from({ length: 2_000 }, (_, i) => `a${i}: isUp`).join(' ')
        const res = await post(`{ ${fields} }`)
        const body = (await res.json()) as { data?: unknown; errors: { message: string }[] }
        expect(body.data).toBeUndefined()
        expect(body.errors[0]?.message).toMatch(/parsing aborted/i)

        const ok = await post('{ isUp }')
        expect(await ok.json()).toEqual({ data: { isUp: true } })
    })

    it('bounds the parse cache across many distinct mid-size documents', async () => {
        const { schema } = await import('~/schema')
        const { yogaLimits } = await import('~/app')
        const limits = yogaLimits()
        const yoga = createYoga({ schema, logging: false, ...limits })
        // ~11 KB each: long aliases stay under the token limit, so they parse and get cached.
        const doc = (i: number) =>
            `{ ${Array.from({ length: 300 }, (_, j) => `q${i}_${'x'.repeat(20)}${j}: __typename`).join(' ')} }`
        for (let i = 0; i < 40; i++) {
            const res = await yoga.fetch('http://x/graphql', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ query: doc(i) }),
            })
            expect(res.status).toBe(200)
            await res.text()
        }
        const { documentCache } = limits.parserAndValidationCache
        expect(documentCache.size).toBeGreaterThan(0)
        expect(documentCache.calculatedSize).toBeLessThanOrEqual(32_768)
    })
})

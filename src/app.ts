import type { DocumentNode } from 'graphql'
import { _createLRUCache, createYoga, type Plugin } from 'graphql-yoga'
import { createServer } from 'node:http'
import { createContext } from '~/context'
import { handleDepthChartFile, matchDepthChartFile } from '~/routes/depthChartFiles.server'
import { handleHealth } from '~/routes/health.server'
import { handleUnsubscribe, matchUnsubscribe } from '~/routes/unsubscribe.server'
import { schema } from '~/schema'

// GHSA-c3v6-8rgv-m77h: a parsed document can take ~500x its text in heap. The body cap
// is 60x the largest client request (~1.5 KB); the parse cache is bounded by document text,
// which holds every web and native document (~12 KB) and retains ~20 MB at worst.
// The token limit (largest client document: ~100 tokens) stops a valid document from
// fanning out into thousands of aliased resolver calls.
// shortcut: _createLRUCache is a yoga @internal export; if a yoga major drops it, typecheck fails here.
const maxTokens: Plugin = {
    onParse: ({ parseFn, setParseFn }) =>
        setParseFn((source, options) => parseFn(source, { ...options, maxLexicalTokens: 1000 })),
}

export const yogaLimits = () => ({
    maxRequestBodySize: 100_000,
    plugins: [maxTokens],
    parserAndValidationCache: {
        documentCache: _createLRUCache<DocumentNode>({ maxSize: 32_768 }),
        errorCache: _createLRUCache({ maxSize: 32_768 }),
    },
})

export const yoga = createYoga({
    schema,
    context: createContext,
    graphiql: process.env.NODE_ENV !== 'production',
    landingPage: false,
    ...yogaLimits(),
})

// Routes needing the raw body (webhooks) or that must stay dependency-free
// (health) are handled before Yoga; everything else is GraphQL.
export const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
        handleHealth(req, res)
        return
    }
    const fileId = req.method === 'GET' ? matchDepthChartFile(req.url ?? '') : null
    if (fileId !== null) {
        void handleDepthChartFile(fileId, res)
        return
    }
    // GET is the link click; POST is the RFC 8058 one-click header.
    if (
        (req.method === 'GET' || req.method === 'POST') &&
        ((req.url ?? '') === '/unsubscribe' || (req.url ?? '').startsWith('/unsubscribe?'))
    ) {
        void handleUnsubscribe(matchUnsubscribe(req.url ?? ''), res)
        return
    }
    yoga(req, res)
})

export default server

import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import mutinynet from './src/services/mutinynet.json'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VUE_APP_')
  const base = process.env.BASE_URL || '/'
  return {
    base,
    cacheDir: /^\d+$/.test(process.env.COINFLIP_BEACON_PORT || '')
      ? `node_modules/.vite-beacon-${process.env.COINFLIP_BEACON_PORT}` : undefined,
    plugins: [vue(), {
      name: 'public-reads',
      transformIndexHtml: {
        order: 'pre',
        handler() {
          return [{
            tag: 'script',
            attrs: { 'data-base': encodeURIComponent(base), 'data-api': encodeURIComponent(env.VUE_APP_API_URL || ''),
              'data-site': mutinynet.site, 'data-default-pool': mutinynet.defaultPool },
            children: readFileSync(new URL('./src/guest-start.js', import.meta.url), 'utf8'),
            injectTo: 'head',
          }]
        },
      },
    }, {
      name: 'guest-startup',
      apply: 'build',
      generateBundle(_, bundle) {
        const queue = Object.values(bundle).filter(chunk => chunk.type === 'chunk' && chunk.isEntry)
        const seen = new Set<string>()
        for (const chunk of queue) {
          if (chunk.type !== 'chunk' || seen.has(chunk.fileName)) continue
          seen.add(chunk.fileName)
          for (const id of Object.keys(chunk.modules)) {
            if (/\/(?:@scure\/bip3[29]|light-bolt11-decoder|@arkade-os\/(?:sdk|swap))\/|\/bls12-381\.js/.test(id.replaceAll('\\', '/'))) {
              this.error(`Guest startup unexpectedly loads ${id}`)
            }
          }
          for (const file of chunk.imports) if (bundle[file]) queue.push(bundle[file])
        }
      },
    }],
    define: { global: 'globalThis', 'process.env': JSON.stringify({ ...env, BASE_URL: base, NODE_ENV: mode }) },
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
      dedupe: ['vue', '@arkade-os/sdk'],
    },
    server: { proxy: { '^/(?:lanes/[a-z][a-z0-9-]{0,23}/)?api/': process.env.COINFLIP_API_URL || 'http://localhost:3001' } },
    optimizeDeps: {
      include: [
        'arkade-coinflip',
        'arkade-coinflip/beacon-market',
        'arkade-coinflip/beacon-vault',
        'arkade-coinflip/beacon-receipt',
        'arkade-coinflip/liquidity-input',
        'arkade-coinflip/liquidity-order',
        'arkade-coinflip/token-vault',
        ...['pool-game-vault', 'pool-input-renewal', 'pool-activity', 'pool-protocol', 'pool-batch-replay', 'pool-indexer', 'quicknet-check',
          'direct-wager', 'direct-relay', 'beacon-submit', 'pool-transactions']
          .map(name => `arkade-coinflip/dist/${name}.js`),
      ],
    },
    build: {
      target: 'es2022',
      // Avoid separate HTTP requests for small modules used together at startup.
      // Keep wallet dependencies out of the public bundle.
      rolldownOptions: {
        output: {
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              {
                name: 'arcade',
                test: /\/(?:src\/services\/(?:arcadeLane|mutinynet|walletPools)\.(?:ts|json)|packages\/lib\/dist\/(?:beacon-ticket|beacon-market|pool-protocol)\.js)$/,
                includeDependenciesRecursively: true,
              },
              { name: 'wallet-table', test: /\/src\/services\/(?:displayOperator|walletExplorer|fundedPoolJournal|beaconTable|poolInputClaims)\.ts$/ },
            ],
          },
        },
      },
      commonjsOptions: { include: [/node_modules/, /packages[\/]lib[\/]dist/] },
    },
  }
})

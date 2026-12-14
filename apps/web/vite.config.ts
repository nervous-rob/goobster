import { build as viteBuild, defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.dirname(fileURLToPath(import.meta.url));
const requireCjs = createRequire(import.meta.url);
const docsBuilder = requireCjs('./docs/build.cjs');
const frontendChunks = requireCjs('../../scripts/lib/frontendChunks.js');

/** Only the explicit shipped Markdown manifest can enter the public bundle. */
function documentationPlugin(): Plugin {
    const id = 'virtual:goobster-docs';
    const resolved = `\0${id}`;
    const repoRoot = path.resolve(root, '../..');
    const manifestPath = path.join(root, 'docs/manifest.json');
    return {
        name: 'goobster-documentation',
        resolveId(source) { if (source === id) return resolved; },
        load(source) {
            if (source !== resolved) return;
            const groups = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const corpus = docsBuilder.buildDocumentation(repoRoot, groups);
            this.addWatchFile(manifestPath);
            for (const page of corpus.pages) this.addWatchFile(path.join(repoRoot, page.source));
            return `export default ${JSON.stringify(corpus)};`;
        },
        handleHotUpdate({ file, server }) {
            if (file !== manifestPath && file !== path.join(repoRoot, 'README.md')
                && !file.startsWith(path.join(repoRoot, 'documentation') + path.sep)) return;
            const module = server.moduleGraph.getModuleById(resolved);
            if (module) server.moduleGraph.invalidateModule(module);
            server.ws.send({ type: 'full-reload' });
            return [];
        }
    };
}

const legacyPath = path.join(root, 'src/legacy.css');
const stylesPath = path.join(root, 'src/styles.css');

/** Inline the token sheet at its import in the stable stylesheet. */
function syncStableCss() {
    const css = fs.readFileSync(stylesPath, 'utf8')
        .replace(/@import\s+['"]\.\/legacy\.css['"];/u, () => fs.readFileSync(legacyPath, 'utf8'));
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'style.css'), css);
    return createHash('sha256').update(css).digest('hex').slice(0, 12);
}

function stableCssPlugin(): Plugin {
    let stamp: string;
    return {
        name: 'goobster-stable-css',
        configResolved() {
            stamp = syncStableCss();
        },
        buildStart() {
            this.addWatchFile(legacyPath);
            this.addWatchFile(stylesPath);
        },
        watchChange(id) {
            if (id === legacyPath || id === stylesPath) stamp = syncStableCss();
        },
        transformIndexHtml: {
            order: 'pre',
            handler(html, { server }) {
                // Let Vite add the base path and hot reload the source sheet in dev.
                // A CSS-only release must still change the service worker's index.html hash.
                const link = server ? 'href="/src/styles.css"' : `href="/style.css" data-version="${stamp}"`;
                return html.replace('href="/app/style.css"', link);
            }
        }
    };
}

/**
 * Feature boundaries in the bundle (scripts/lib/frontendChunks.js): label the
 * module graph once it is built, then name every chunk (and its stylesheet)
 * that only one feature's rooms reach `assets/feature-<id>-…`. Rollup's own
 * code splitting is unchanged; only the file names carry the owner.
 */
function featureChunksPlugin(): Plugin {
    const rooms = requireCjs('./src/lib/rooms.cjs');
    const catalog = requireCjs('../../packages/core/features/catalog.js');
    // Rollup module ids are posix paths on every platform; so must be the keys we look them up by.
    const entries = new Map<string, string>(frontendChunks.featureRouteModules(rooms)
        .map(({ module, feature }: { module: string; feature: string }) => [normalizePath(path.join(root, 'src', module)), feature]));
    const requires = frontendChunks.requiresOf(catalog);
    let labels = new Map<string, string>();
    const featureOf = (moduleIds: readonly string[]) => frontendChunks.chunkFeature(moduleIds, labels) as string | null;
    return {
        name: 'goobster-feature-chunks',
        apply: 'build',
        buildEnd() {
            for (const module of entries.keys()) {
                if (!this.getModuleInfo(module)) this.error(`lib/rooms.cjs names ${path.relative(root, module)}, which the build never loaded`);
            }
            labels = frontendChunks.labelModules({
                moduleIds: this.getModuleIds(),
                getModuleInfo: (id: string) => this.getModuleInfo(id),
                entries,
                requires
            });
        },
        closeBundle(error?: Error) {
            // Rollup also runs this hook after a failed build; the dist is not there then, and the build error is the one to report.
            if (error) return;
            const dist = path.join(root, 'dist');
            const frontend = Object.fromEntries(catalog.FEATURE_IDS.map((id: string) => [id, catalog.FEATURES[id].payload?.frontend || []]));
            const analysis = frontendChunks.analyseDist(dist, { requires, frontend });
            if (analysis.violations.length) {
                this.error(`feature chunk closure broken: ${JSON.stringify(analysis.violations.slice(0, 10))}`);
            }
            frontendChunks.writeFeatureChunks(dist, analysis);
        },
        outputOptions(options) {
            return {
                ...options,
                chunkFileNames: (chunk) => {
                    const feature = featureOf(chunk.moduleIds);
                    return feature ? `assets/feature-${feature}-[name]-[hash].js` : 'assets/[name]-[hash].js';
                },
                assetFileNames: (asset) => {
                    const origin = (asset.originalFileNames || [])[0];
                    const feature = origin && /\.css$/.test(asset.names?.[0] || '') ? featureOf([normalizePath(path.resolve(root, origin))]) : null;
                    return feature ? `assets/feature-${feature}-[name]-[hash][extname]` : 'assets/[name]-[hash][extname]';
                }
            };
        }
    };
}

/**
 * The setup client is a second, separate build (vite.setup.config.ts) that
 * lands in dist/setup, so `npm run build:web` produces both. It shares no
 * chunk with the portal and has no feature labels: checkSetupClient fails the
 * build if a file of it is named like a feature's or the page is missing.
 */
function setupClientPlugin(): Plugin {
    return {
        name: 'goobster-setup-client',
        apply: 'build',
        async closeBundle(error?: Error) {
            if (error) return;
            const dist = path.join(root, 'dist');
            await viteBuild({ configFile: path.join(root, 'vite.setup.config.ts'), logLevel: 'warn' });
            const problems = frontendChunks.checkSetupClient(dist) as string[];
            if (problems.length) this.error(`the setup client is not core: ${problems.join('; ')}`);
        }
    };
}

export default defineConfig({
    plugins: [react(), stableCssPlugin(), documentationPlugin(), featureChunksPlugin(), setupClientPlugin()],
    base: '/app/',
    resolve: {
        alias: {
            '@music-lab': path.join(root, 'src/music-lab')
        }
    },
    optimizeDeps: {
        include: ['tone']
    },
    server: {
        port: 5173,
        proxy: {
            '/api': 'http://127.0.0.1:3000',
            '/app/vendor': 'http://127.0.0.1:3000'
        }
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        sourcemap: true,
        manifest: true
    }
});

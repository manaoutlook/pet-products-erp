import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http, { type Server } from 'node:http';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { registerVersionRoutes } from '../../../server/version-routes';
import {
    UNKNOWN_VERSION,
    appVersion,
    packageJsonPath,
    readVersionFromPackageJson,
} from '../../../server/app-version';

/**
 * `GET /api/version` is how staging and production are compared after a deploy
 * (`npm run version:compare -- <staging-url> <prod-url>`), so a wrong or unreadable answer here
 * is a release that looks fine and is not. Two things must hold:
 *
 *  - the number comes from `package.json`, the file the deploy bumps and the build ships;
 *  - a server that cannot read it says `0.0.0` and keeps serving, rather than failing to boot.
 *
 * AI Agent Note: requests go through node:http rather than fetch(), because the backend suite
 * runs under happy-dom and its fetch() refuses a cross-origin request to 127.0.0.1:<port>.
 */

function get(baseUrl: string, pathname: string): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: new URL(baseUrl).port, path: pathname }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk as Buffer));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

const declaredVersion = (): string =>
    (JSON.parse(readFileSync(packageJsonPath(), 'utf8')) as { version: string }).version;

describe('GET /api/version', () => {
    let server: Server;
    let baseUrl: string;
    const originalAppEnv = process.env.APP_ENV;

    beforeAll(async () => {
        const app = express();
        registerVersionRoutes(app);
        server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.once('listening', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        if (originalAppEnv === undefined) delete process.env.APP_ENV;
        else process.env.APP_ENV = originalAppEnv;
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('reports the version package.json declares, so both environments can be compared', async () => {
        process.env.APP_ENV = 'staging';

        const { status, json } = await get(baseUrl, '/api/version');

        expect(status).toBe(200);
        expect(json.version).toBe(declaredVersion());
        expect(json.version).toBe(appVersion());
        // Same number the app renders (client/src/components/Layout/AppVersion.tsx).
        expect(json.version).toMatch(/^\d+\.\d+\.\d+/);
    });

    it('names the environment it is serving, from its own APP_ENV', async () => {
        process.env.APP_ENV = 'production';

        const { json } = await get(baseUrl, '/api/version');

        expect(json.environment).toBe('production');
    });

    it('reports an unset APP_ENV as unknown, never as production', async () => {
        delete process.env.APP_ENV;

        const { json } = await get(baseUrl, '/api/version');

        expect(json.environment).toBe('unknown');
        // The version is unaffected: it describes the code, not the machine.
        expect(json.version).toBe(declaredVersion());
    });

    it('answers without a session, because the login screen and the deploy script need it', async () => {
        // No cookie, no Authorization header - a 401 here would break `version:compare` and the
        // monitor that polls the same endpoint.
        const { status } = await get(baseUrl, '/api/version');
        expect(status).toBe(200);
    });
});

describe('readVersionFromPackageJson', () => {
    it('reads the repository package.json and ignores build metadata', () => {
        expect(readVersionFromPackageJson(packageJsonPath())).toBe(declaredVersion());
        expect(packageJsonPath().endsWith('package.json')).toBe(true);
    });

    it('returns UNKNOWN_VERSION instead of throwing when the file is missing', () => {
        // The deploy can run from a checkout without package.json only if something is very
        // wrong - but "very wrong" must still boot, and must not claim a version.
        expect(readVersionFromPackageJson(path.join(os.tmpdir(), 'no-such-package.json'))).toBe(
            UNKNOWN_VERSION,
        );
        expect(UNKNOWN_VERSION).toBe('0.0.0');
    });

    it('returns UNKNOWN_VERSION for a malformed file or a missing version field', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'smart-erp-version-'));
        try {
            const broken = path.join(dir, 'broken.json');
            writeFileSync(broken, '{ "version": ', 'utf8');
            expect(readVersionFromPackageJson(broken)).toBe(UNKNOWN_VERSION);

            const noVersion = path.join(dir, 'no-version.json');
            writeFileSync(noVersion, JSON.stringify({ name: 'rest-express' }), 'utf8');
            expect(readVersionFromPackageJson(noVersion)).toBe(UNKNOWN_VERSION);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

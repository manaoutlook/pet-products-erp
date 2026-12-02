import { describe, it, expect } from 'vitest';
import {
    REQUIRED_RUNTIME_MODULES,
    formatDependencyProblems,
    verifyRuntimeDependencies,
    type ModuleLoader,
} from '../../server/dependencies';

/**
 * `verifyRuntimeDependencies` is the check that stands between a half-installed `node_modules`
 * and a running ERP. A broken install boots, answers `GET /api/health` with 200 and serves the
 * UI, then fails every POST while body-parser decodes it - production answered login and the
 * website sync with `Cannot find module '../encodings'` for hours because nothing checked.
 *
 * Two properties matter:
 *  - a healthy tree passes, so the deploy and the boot guard never block a good release;
 *  - the lazy `iconv-lite` codec load is exercised, because `require("iconv-lite")` alone
 *    succeeds on exactly the broken tree that started this.
 */

describe('verifyRuntimeDependencies', () => {
    it('passes on this checkout', () => {
        expect(verifyRuntimeDependencies()).toEqual([]);
    });

    it('names the modules a server request cannot live without', () => {
        expect(REQUIRED_RUNTIME_MODULES).toEqual(
            expect.arrayContaining(['express', 'body-parser', 'iconv-lite'])
        );
    });

    it('reports a module that cannot be loaded', () => {
        const load: ModuleLoader = (id) => {
            if (id === 'postgres') throw new Error("Cannot find module 'postgres'");
            if (id === 'iconv-lite') return { decode: () => 'smart-erp' };
            return () => undefined;
        };

        expect(verifyRuntimeDependencies(load)).toEqual([
            { module: 'postgres', reason: "Cannot find module 'postgres'" },
        ]);
    });

    it('catches the lazy iconv-lite codec load that broke every POST', () => {
        // `require("iconv-lite")` succeeds on the broken install; only decoding touches
        // `encodings/`, which is the directory an interrupted `npm ci` leaves out.
        const load: ModuleLoader = (id) => {
            if (id === 'iconv-lite') {
                return {
                    decode: () => {
                        throw new Error("Cannot find module '../encodings'");
                    },
                };
            }
            return () => undefined;
        };

        expect(verifyRuntimeDependencies(load)).toEqual([
            { module: 'iconv-lite', reason: "Cannot find module '../encodings'" },
        ]);
    });

    it('never throws, and lists every broken module with the repair command', () => {
        const load: ModuleLoader = (id) => {
            if (id === 'express' || id === 'raw-body') throw new Error('missing');
            if (id === 'iconv-lite') return { decode: () => 'smart-erp' };
            return () => undefined;
        };

        const problems = verifyRuntimeDependencies(load);
        const report = formatDependencyProblems(problems);

        expect(problems).toHaveLength(2);
        expect(report).toContain('express: missing');
        expect(report).toContain('raw-body: missing');
        expect(report).toContain('rm -rf node_modules && npm ci');
    });
});

import { describe, it, expect } from 'vitest';
import {
    compareVersions,
    describeVersion,
    formatVersion,
    isVersion,
    nextVersion,
    parseVersion,
} from '@shared/version';

/**
 * The version arithmetic behind the deploy: if `nextVersion` is wrong by one, staging and
 * production disagree the moment either is redeployed, and the number a user reads off the
 * screen stops meaning "the code you are running". These assertions pin the arithmetic, not the
 * file I/O (that is exercised against a real git remote in the release checklist).
 */

describe('parseVersion', () => {
    it('reads a plain release', () => {
        expect(parseVersion('1.0.7')).toEqual({ major: 1, minor: 0, patch: 7, prerelease: null });
    });

    it('keeps a prerelease and ignores build metadata', () => {
        expect(parseVersion('2.3.4-beta.2')).toEqual({
            major: 2,
            minor: 3,
            patch: 4,
            prerelease: 'beta.2',
        });
        expect(parseVersion('2.3.4+sha.abc123')).toEqual({
            major: 2,
            minor: 3,
            patch: 4,
            prerelease: null,
        });
    });

    it('tolerates surrounding whitespace from a hand-edited package.json', () => {
        expect(parseVersion(' 1.2.3 ')?.patch).toBe(3);
    });

    it('rejects anything that is not a version, so a deploy stops instead of guessing', () => {
        // The failure this prevents: `undefined.0.0` shipped as a release number.
        for (const value of [undefined, null, '', 'v1.0.0', '1.0', '1.0.0.0', 'one.two.three', 1]) {
            expect(parseVersion(value)).toBeNull();
            expect(isVersion(value)).toBe(false);
        }
    });
});

describe('nextVersion', () => {
    it('bumps the patch - the level a deploy uses', () => {
        expect(nextVersion('1.0.0')).toBe('1.0.1');
        expect(nextVersion('1.0.9')).toBe('1.0.10');
        expect(nextVersion('1.0.0', 'patch')).toBe('1.0.1');
    });

    it('resets the lower parts for a minor or major release', () => {
        expect(nextVersion('1.4.9', 'minor')).toBe('1.5.0');
        expect(nextVersion('1.4.9', 'major')).toBe('2.0.0');
    });

    it('publishes a prerelease as its plain version on a patch bump', () => {
        // 1.2.0-beta.1 never reached customers, so 1.2.0 is the next release - not 1.2.1.
        expect(nextVersion('1.2.0-beta.1')).toBe('1.2.0');
    });

    it('throws rather than inventing a version from a broken one', () => {
        expect(() => nextVersion('not-a-version')).toThrow(/not a version/);
    });
});

describe('formatVersion / describeVersion', () => {
    it('prints the tag form users see next to the environment badge', () => {
        expect(formatVersion('1.0.7')).toBe('v1.0.7');
        expect(describeVersion('1.0.7')).toBe('v1.0.7');
    });

    it('never prints a bare "v" for a missing version', () => {
        expect(formatVersion(null)).toBe('');
        expect(formatVersion(undefined)).toBe('');
        expect(formatVersion('')).toBe('');
        expect(describeVersion(null)).toBe('unknown version');
    });
});

describe('compareVersions', () => {
    it('orders releases numerically, not alphabetically', () => {
        // "1.0.10" < "1.0.9" as strings - the bug this test exists for.
        expect(compareVersions('1.0.9', '1.0.10')).toBeLessThan(0);
        expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
        expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
    });

    it('treats the same version as equal, which is what the cross-environment check asks', () => {
        expect(compareVersions('1.0.7', '1.0.7')).toBe(0);
        expect(compareVersions('1.0.7', '1.0.7+build.2')).toBe(0);
    });

    it('sorts a prerelease before its release', () => {
        expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
        expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0);
    });

    it('refuses to compare nonsense instead of reporting "equal"', () => {
        expect(() => compareVersions('1.0.0', 'latest')).toThrow(/Cannot compare/);
    });
});

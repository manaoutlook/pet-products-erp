import { describe, it, expect } from 'vitest';
import { parseMasterDataImageUrl } from '../../../server/routes';

/**
 * The three master data PUT handlers all read `imageUrl` through this helper, so its
 * three outcomes decide what happens to a stored picture:
 *
 *   undefined -> the field was not sent, leave the picture alone
 *   null / "" -> the user removed the picture
 *   a URL     -> store it
 *
 * A regression here is invisible in the UI until someone loses a logo on a rename.
 */
describe('parseMasterDataImageUrl', () => {
    it('leaves the picture alone when the field is missing', () => {
        expect(parseMasterDataImageUrl(undefined)).toEqual({ ok: true, value: undefined });
    });

    it('clears the picture for null or an empty string', () => {
        expect(parseMasterDataImageUrl(null)).toEqual({ ok: true, value: null });
        expect(parseMasterDataImageUrl('')).toEqual({ ok: true, value: null });
    });

    it('accepts an upload URL and an http(s) URL, trimmed', () => {
        expect(parseMasterDataImageUrl('/uploads/master-data/1700000000-abc.png')).toEqual({
            ok: true,
            value: '/uploads/master-data/1700000000-abc.png',
        });
        expect(parseMasterDataImageUrl('  https://cdn.example.com/logo.png  ')).toEqual({
            ok: true,
            value: 'https://cdn.example.com/logo.png',
        });
    });

    it('rejects a URL that is not an upload or an http(s) image', () => {
        for (const value of [
            '/etc/passwd',
            'javascript:alert(1)',
            'data:image/png;base64,AAAA',
            '/uploads/products/123.png',
        ]) {
            const result = parseMasterDataImageUrl(value);
            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.message).toMatch(/Picture URL/);
            }
        }
    });

    it('rejects a value that is not a string at all', () => {
        expect(parseMasterDataImageUrl({ url: '/uploads/master-data/x.png' }).ok).toBe(false);
        expect(parseMasterDataImageUrl(42).ok).toBe(false);
    });

    it('rejects a URL longer than the column allows', () => {
        const tooLong = `https://cdn.example.com/${'a'.repeat(500)}.png`;
        const result = parseMasterDataImageUrl(tooLong);

        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.message).toMatch(/too long/i);
        }
    });
});

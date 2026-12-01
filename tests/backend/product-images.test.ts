import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
    MASTER_DATA_IMAGE_URL_PREFIX,
    MAX_GALLERY_IMAGES,
    MAX_IMAGE_BYTES,
    PRODUCT_IMAGE_URL_PREFIX,
    ProductImageError,
    isMasterDataImageUrl,
    isProductImageUrl,
    masterDataImagesDir,
    productImagesDir,
    saveMasterDataImage,
    saveProductImage,
} from '../../server/product-images';

/**
 * Product pictures are stored as files and referenced by a short URL, so this
 * module is the boundary that decides what a product row may point at. These
 * tests pin down the accepted formats, the size ceiling and the fact that the
 * bytes really land in uploads/products/.
 */

// 1x1 transparent PNG - the smallest thing that is genuinely a PNG.
const PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const writtenFiles: string[] = [];

/** Track the files a test created so the uploads directory stays clean. */
async function saveAndTrack(dataUrl: string) {
    const url = await saveProductImage(dataUrl);
    writtenFiles.push(path.join(productImagesDir, path.basename(url)));
    return url;
}

describe('product image storage', () => {
    afterEach(async () => {
        await Promise.all(
            writtenFiles.splice(0).map((file) => fs.rm(file, { force: true }))
        );
    });

    it('writes the picture to disk and returns a public URL', async () => {
        const url = await saveAndTrack(PNG_DATA_URL);

        expect(url.startsWith(PRODUCT_IMAGE_URL_PREFIX)).toBe(true);
        expect(url.endsWith('.png')).toBe(true);
        expect(isProductImageUrl(url)).toBe(true);

        const file = path.join(productImagesDir, path.basename(url));
        const stat = await fs.stat(file);
        expect(stat.size).toBeGreaterThan(0);
    });

    it('gives two uploads of the same picture different names', async () => {
        const first = await saveAndTrack(PNG_DATA_URL);
        const second = await saveAndTrack(PNG_DATA_URL);

        expect(first).not.toBe(second);
    });

    it('accepts the formats the browser compression can produce', async () => {
        const jpeg = await saveAndTrack(
            'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA=='
        );
        const webp = await saveAndTrack('data:image/webp;base64,UklGRgAAAABXRUJQ');

        expect(jpeg.endsWith('.jpg')).toBe(true);
        expect(webp.endsWith('.webp')).toBe(true);
    });

    it('rejects values that are not base64 image data URLs', async () => {
        await expect(saveProductImage('https://example.com/cat.png')).rejects.toBeInstanceOf(
            ProductImageError
        );
        await expect(saveProductImage('not-an-image')).rejects.toBeInstanceOf(ProductImageError);
    });

    it('rejects unsupported image formats such as SVG', async () => {
        await expect(
            saveProductImage('data:image/svg+xml;base64,PHN2Zy8+')
        ).rejects.toThrow(/Unsupported image format/);
    });

    it('rejects an empty payload', async () => {
        await expect(saveProductImage('data:image/png;base64,')).rejects.toBeInstanceOf(
            ProductImageError
        );
    });

    it('caps the decoded picture at 5 MB', async () => {
        expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);

        const oversized = `data:image/png;base64,${Buffer.alloc(MAX_IMAGE_BYTES + 1).toString(
            'base64'
        )}`;

        await expect(saveProductImage(oversized)).rejects.toThrow(/too large/i);
    });

    it('stores ten extra pictures per product alongside the featured one', () => {
        expect(MAX_GALLERY_IMAGES).toBe(10);
    });

    it('only accepts upload URLs or http(s) hosts as product picture URLs', () => {
        expect(isProductImageUrl('/uploads/products/123.png')).toBe(true);
        expect(isProductImageUrl('https://cdn.example.com/cat.png')).toBe(true);
        expect(isProductImageUrl('http://cdn.example.com/cat.png')).toBe(true);
        expect(isProductImageUrl('javascript:alert(1)')).toBe(false);
        expect(isProductImageUrl('/etc/passwd')).toBe(false);
        expect(isProductImageUrl('data:image/png;base64,AAAA')).toBe(false);
    });
});

/**
 * Categories, brands and supplier logos use the same storage rules as product
 * pictures, but land in their own directory (`uploads/master-data/`) so the two
 * kinds of picture can be told apart from the URL alone.
 */
describe('master data picture storage', () => {
    afterEach(async () => {
        await Promise.all(
            writtenFiles.splice(0).map((file) => fs.rm(file, { force: true }))
        );
    });

    async function saveMasterDataAndTrack(dataUrl: string) {
        const url = await saveMasterDataImage(dataUrl);
        writtenFiles.push(path.join(masterDataImagesDir, path.basename(url)));
        return url;
    }

    it('writes the picture to uploads/master-data and returns its URL', async () => {
        const url = await saveMasterDataAndTrack(PNG_DATA_URL);

        expect(url.startsWith(MASTER_DATA_IMAGE_URL_PREFIX)).toBe(true);
        expect(url.endsWith('.png')).toBe(true);
        expect(isMasterDataImageUrl(url)).toBe(true);
        // A master data picture is not a product picture
        expect(isProductImageUrl(url)).toBe(false);

        const stat = await fs.stat(path.join(masterDataImagesDir, path.basename(url)));
        expect(stat.size).toBeGreaterThan(0);
    });

    it('keeps master data pictures apart from product pictures', async () => {
        const masterDataUrl = await saveMasterDataAndTrack(PNG_DATA_URL);
        const productUrl = await saveAndTrack(PNG_DATA_URL);

        expect(path.dirname(path.join(masterDataImagesDir, path.basename(masterDataUrl)))).toBe(
            masterDataImagesDir
        );
        expect(path.dirname(path.join(productImagesDir, path.basename(productUrl)))).toBe(
            productImagesDir
        );
    });

    it('rejects the same payloads as the product upload', async () => {
        await expect(saveMasterDataImage('https://example.com/logo.png')).rejects.toBeInstanceOf(
            ProductImageError
        );
        await expect(saveMasterDataImage('data:text/plain;base64,AAAA')).rejects.toBeInstanceOf(
            ProductImageError
        );
        await expect(saveMasterDataImage('data:image/svg+xml;base64,PHN2Zy8+')).rejects.toThrow(
            /Invalid image data|Unsupported image format/
        );
        // A valid header with an empty payload is rejected too
        await expect(saveMasterDataImage('data:image/png;base64,')).rejects.toThrow(
            ProductImageError
        );
    });

    it('accepts upload URLs or http(s) hosts as master data picture URLs', () => {
        expect(isMasterDataImageUrl('/uploads/master-data/123.png')).toBe(true);
        expect(isMasterDataImageUrl('https://cdn.example.com/logo.svg')).toBe(true);
        expect(isMasterDataImageUrl('http://cdn.example.com/logo.png')).toBe(true);
        // Product uploads are not master data pictures
        expect(isMasterDataImageUrl('/uploads/products/123.png')).toBe(false);
        expect(isMasterDataImageUrl('javascript:alert(1)')).toBe(false);
        expect(isMasterDataImageUrl('/etc/passwd')).toBe(false);
        expect(isMasterDataImageUrl('data:image/png;base64,AAAA')).toBe(false);
    });
});

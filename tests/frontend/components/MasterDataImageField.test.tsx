import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import {
    MASTER_DATA_IMAGE_ENDPOINT,
    MasterDataImageField,
} from '@/components/master-data/MasterDataImageField';
import { ProductImageUploadError } from '@/utils/product-image-upload';

const { toastMock, uploadMock } = vi.hoisted(() => ({
    toastMock: vi.fn(),
    uploadMock: vi.fn(),
}));

vi.mock('@/hooks/use-toast', () => ({
    useToast: () => ({ toast: toastMock, toasts: [], dismiss: vi.fn() }),
}));

// The upload helper owns the network + canvas work, so it is replaced: these
// tests are about what the picker does with the URL the endpoint returns.
vi.mock('@/utils/product-image-upload', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/product-image-upload')>();
    return { ...actual, uploadImageFile: uploadMock };
});

/**
 * The field is controlled - the category/brand/supplier form owns `imageUrl`.
 * The harness mirrors that so the assertions can read the value that would be
 * submitted.
 */
function Harness({
    initialValue = null,
    variant = 'square',
}: {
    initialValue?: string | null;
    variant?: 'square' | 'logo';
}) {
    const [imageUrl, setImageUrl] = useState<string | null>(initialValue);

    return (
        <>
            <MasterDataImageField
                label="Category Picture (optional)"
                description="Shown on the category list."
                value={imageUrl}
                onChange={setImageUrl}
                variant={variant}
            />
            <p data-testid="form-state">{JSON.stringify({ imageUrl })}</p>
        </>
    );
}

const formState = () => JSON.parse(screen.getByTestId('form-state').textContent ?? '{}');

const makeFile = (name = 'logo.png', type = 'image/png') =>
    new File(['binary'], name, { type });

describe('MasterDataImageField', () => {
    beforeEach(() => {
        uploadMock.mockReset();
        toastMock.mockReset();
    });

    afterEach(() => {
        cleanup();
    });

    it('uploads a picked file to the master data endpoint and shows it', async () => {
        uploadMock.mockResolvedValue('/uploads/master-data/category.png');
        render(<Harness />);

        expect(screen.queryByRole('img')).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Category Picture (optional)'), {
            target: { files: [makeFile()] },
        });

        await waitFor(() =>
            expect(formState().imageUrl).toBe('/uploads/master-data/category.png')
        );
        // The file goes to the master data endpoint, not the product one.
        expect(uploadMock).toHaveBeenCalledTimes(1);
        expect(uploadMock.mock.calls[0][1]).toBe(MASTER_DATA_IMAGE_ENDPOINT);
        expect(screen.getByRole('img', { name: 'Category Picture (optional)' })).toHaveAttribute(
            'src',
            '/uploads/master-data/category.png'
        );
        // A picture can be replaced or removed once it exists.
        expect(screen.getByRole('button', { name: /replace/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /remove/i })).toBeInTheDocument();
    });

    it('clears the picture', async () => {
        const user = userEvent.setup();
        render(<Harness initialValue="/uploads/master-data/brand.png" />);

        await user.click(screen.getByRole('button', { name: /remove/i }));

        expect(formState().imageUrl).toBeNull();
        expect(screen.getByRole('button', { name: /upload/i })).toBeInTheDocument();
    });

    it('shows the stored picture when the form is opened for editing', () => {
        render(<Harness initialValue="https://cdn.example.com/brand.png" />);

        expect(screen.getByRole('img')).toHaveAttribute(
            'src',
            'https://cdn.example.com/brand.png'
        );
        // Nothing was uploaded - the stored URL is simply displayed.
        expect(uploadMock).not.toHaveBeenCalled();
    });

    it('shows the upload error in a destructive toast and keeps the field empty', async () => {
        uploadMock.mockRejectedValue(new ProductImageUploadError('The image is too large.'));
        render(<Harness />);

        fireEvent.change(screen.getByLabelText('Category Picture (optional)'), {
            target: { files: [makeFile()] },
        });

        await waitFor(() =>
            expect(toastMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: 'The image is too large.',
                    variant: 'destructive',
                })
            )
        );
        expect(formState().imageUrl).toBeNull();
    });
});

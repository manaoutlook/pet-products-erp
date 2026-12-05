import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Toaster } from '@/components/ui/toaster';
import { toast } from '@/hooks/use-toast';

/**
 * The copy button is a single, centralized piece of the `Toaster`: whatever combination of
 * `title`/`description` a call site passes, the user must be able to copy the message. These tests
 * pin that - title-only toasts used to render no copy icon at all.
 */
const writeText = vi.fn().mockResolvedValue(undefined);

function mockClipboard() {
    Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
    });
}

afterEach(() => {
    cleanup();
    writeText.mockClear();
});

describe('Toaster - centralized copy button', () => {
    it('renders a copy button for a title-only toast and copies the title', async () => {
        mockClipboard();
        toast({ title: 'Company name is required', variant: 'destructive' });

        render(<Toaster />);

        fireEvent.click(screen.getByTestId('toast-copy'));

        await waitFor(() =>
            expect(writeText).toHaveBeenCalledWith('Company name is required')
        );
        await waitFor(() =>
            expect(screen.getByTestId('toast-copy')).toHaveAttribute(
                'aria-label',
                'Message copied'
            )
        );
    });

    it('copies the title and the description together', async () => {
        mockClipboard();
        toast({
            title: 'Company name is required',
            description: 'Enter a name before saving.',
            variant: 'destructive',
        });

        render(<Toaster />);

        // Only one button per toast - the description hosts it when there is one.
        expect(screen.getAllByTestId('toast-copy')).toHaveLength(1);

        fireEvent.click(screen.getByTestId('toast-copy'));

        await waitFor(() =>
            expect(writeText).toHaveBeenCalledWith(
                'Company name is required\nEnter a name before saving.'
            )
        );
    });

    it('renders a copy button for a description-only toast', async () => {
        mockClipboard();
        toast({ description: 'Template downloaded', variant: 'success' });

        render(<Toaster />);

        fireEvent.click(screen.getByTestId('toast-copy'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith('Template downloaded'));
    });

    it('still offers the title text when the description is structured content', async () => {
        mockClipboard();
        toast({
            title: 'Import finished',
            description: <span>3 rows imported</span>,
            variant: 'success',
        });

        render(<Toaster />);

        expect(screen.getAllByTestId('toast-copy')).toHaveLength(1);

        fireEvent.click(screen.getByTestId('toast-copy'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith('Import finished'));
    });
});

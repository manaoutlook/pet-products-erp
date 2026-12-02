import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
    Toast,
    ToastDescription,
    ToastProvider,
    ToastTitle,
    ToastViewport,
} from '@/components/ui/toast';

function renderToast(variant?: 'default' | 'destructive' | 'success', showCopy = false) {
    return render(
        <ToastProvider>
            <Toast variant={variant} open>
                <div>
                    <ToastTitle>Success</ToastTitle>
                    <ToastDescription showCopy={showCopy}>
                        Product &quot;Leash&quot; updated successfully
                    </ToastDescription>
                </div>
            </Toast>
            <ToastViewport />
        </ToastProvider>
    );
}

const writeText = vi.fn().mockResolvedValue(undefined);

function renderCopyToast(message: string, variant: 'default' | 'destructive' | 'success') {
    Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
    });

    return render(
        <ToastProvider>
            <Toast variant={variant} open>
                <div>
                    <ToastTitle>The sync failed</ToastTitle>
                    <ToastDescription showCopy>{message}</ToastDescription>
                </div>
            </Toast>
            <ToastViewport />
        </ToastProvider>
    );
}

describe('Toast - destructive variant', () => {
    it('renders a red background with white text', () => {
        renderToast('destructive');

        const toast = screen.getByText('Success').closest('li');

        expect(toast).not.toBeNull();
        expect(toast).toHaveClass('bg-red-600');
        expect(toast).toHaveClass('text-white');
        // The `destructive` class drives the group-* overrides (e.g. the close button).
        expect(toast).toHaveClass('destructive');
        expect(toast).not.toHaveClass('bg-green-600');
    });

    it('renders the destructive title and description in bold white text', () => {
        renderToast('destructive');

        expect(screen.getByText('Success')).toHaveClass('group-[.destructive]:font-bold');
        expect(
            screen.getByText('Product "Leash" updated successfully')
        ).toHaveClass('group-[.destructive]:font-bold', 'group-[.destructive]:opacity-100');
    });
});
describe('Toast - success variant', () => {

    it('renders a green background with white text', () => {
        renderToast('success');

        const toast = screen.getByText('Success').closest('li');

        expect(toast).not.toBeNull();
        expect(toast).toHaveClass('bg-green-600');
        expect(toast).toHaveClass('text-white');
        // The `success` class drives the group-* overrides (e.g. the close button).
        expect(toast).toHaveClass('success');
        expect(toast).not.toHaveClass('bg-destructive');
    });

    it('renders the success title and description in bold white text', () => {
        renderToast('success');

        // The group-[.success] variant on the title/description is what makes the
        // text bold (and fully opaque) so it stays readable on the green background.
        expect(screen.getByText('Success')).toHaveClass('group-[.success]:font-bold');
        expect(
            screen.getByText('Product "Leash" updated successfully')
        ).toHaveClass('group-[.success]:font-bold', 'group-[.success]:opacity-100');
    });

    it('keeps the neutral styling for the default variant', () => {
        renderToast();

        const toast = screen.getByText('Success').closest('li');

        expect(toast).toHaveClass('bg-background');
        expect(toast).not.toHaveClass('bg-green-600');
    });
});

/**
 * A failed sync shows a stack trace: one unbroken path such as
 * `/opt/SmartERP/node_modules/iconv-lite/lib/index.js`. The earlier implementation laid the copy
 * button out *inside* the scrollable description with `justify-between`, so the long path pushed
 * it past the visible edge - the red toast the operator most needs to copy was the one with no
 * copy button. These tests pin both the action and the layout that keeps it on screen.
 */
describe('Toast - copy button', () => {
    afterEach(() => {
        writeText.mockClear();
    });

    const stackTrace =
        "Cannot find module '../encodings'\nRequire stack:\n- /opt/SmartERP/node_modules/iconv-lite/lib/index.js\n- /opt/SmartERP/node_modules/raw-body/index.js";

    it('copies the whole message from a destructive toast', async () => {
        renderCopyToast(stackTrace, 'destructive');

        fireEvent.click(screen.getByTestId('toast-copy'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith(stackTrace));
        await waitFor(() =>
            expect(screen.getByTestId('toast-copy')).toHaveAttribute('aria-label', 'Message copied')
        );
    });

    it('keeps the button outside the scrolling text area, so a long path cannot hide it', () => {
        renderCopyToast(stackTrace, 'destructive');

        const button = screen.getByTestId('toast-copy');
        const description = screen.getByText(/Cannot find module/);

        expect(button).toHaveClass('shrink-0');
        expect(description).toHaveClass('min-w-0', 'flex-1', 'break-words');
        expect(description.contains(button)).toBe(false);
        expect(button.parentElement).toBe(description.parentElement);
    });

    it('renders a white icon on the red and green variants', () => {
        const { unmount } = renderCopyToast(stackTrace, 'destructive');
        expect(screen.getByTestId('toast-copy')).toHaveClass('group-[.destructive]:text-white');
        unmount();

        renderCopyToast('Saved', 'success');
        expect(screen.getByTestId('toast-copy')).toHaveClass('group-[.success]:text-white');
    });

    it('renders no copy button when the description is not plain text', () => {
        render(
            <ToastProvider>
                <Toast variant="destructive" open>
                    <ToastDescription showCopy>
                        <span>structured message</span>
                    </ToastDescription>
                </Toast>
                <ToastViewport />
            </ToastProvider>
        );

        expect(screen.queryByTestId('toast-copy')).toBeNull();
    });
});

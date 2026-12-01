import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangePasswordDialog } from '@/components/auth/ChangePasswordDialog';

/**
 * The change-password dialog.
 *
 * The contract: the operator must type the new password twice and it must satisfy the
 * shared policy before anything is sent. These tests fail if the rules drift away from
 * `shared/password-policy.ts` or if a mismatch is posted to the API.
 */

const toastMock = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/use-toast', () => ({
    useToast: () => ({ toast: toastMock, toasts: [], dismiss: vi.fn() }),
}));

function okResponse(data: unknown = { message: 'Password updated successfully' }) {
    return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => data,
        text: async () => JSON.stringify(data),
    } as Response);
}

async function openDialog() {
    const user = userEvent.setup();
    render(<ChangePasswordDialog />);
    await user.click(screen.getByRole('button', { name: /change password/i }));
    const dialog = await screen.findByRole('dialog');
    return { user, dialog };
}

describe('ChangePasswordDialog', () => {
    beforeEach(() => {
        toastMock.mockClear();
        Element.prototype.hasPointerCapture = vi.fn(() => false) as any;
        Element.prototype.setPointerCapture = vi.fn() as any;
        Element.prototype.releasePointerCapture = vi.fn() as any;
        Element.prototype.scrollIntoView = vi.fn() as any;
        vi.stubGlobal('fetch', vi.fn(() => okResponse()));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('asks for the current password and the new password twice', async () => {
        const { dialog } = await openDialog();

        expect(within(dialog).getByLabelText('Current Password')).toHaveAttribute('type', 'password');
        expect(within(dialog).getByLabelText('New Password')).toHaveAttribute('type', 'password');
        expect(within(dialog).getByLabelText('Confirm New Password')).toHaveAttribute('type', 'password');

        // The five rules are listed up front, all unmet on an empty field.
        const requirements = within(dialog).getByRole('list', { name: 'Password requirements' });
        expect(within(requirements).getAllByRole('listitem')).toHaveLength(5);
        expect(within(requirements).getAllByText('- not met')).toHaveLength(5);
    });

    it('refuses a confirmation that does not match without calling the API', async () => {
        const { user, dialog } = await openDialog();

        await user.type(within(dialog).getByLabelText('Current Password'), 'test123');
        await user.type(within(dialog).getByLabelText('New Password'), 'NewSecurePass1!');
        await user.type(within(dialog).getByLabelText('Confirm New Password'), 'NewSecurePass2!');
        await user.click(within(dialog).getByRole('button', { name: /update password/i }));

        expect(await within(dialog).findByText('The two passwords do not match')).toBeTruthy();
        expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    });

    it('refuses a new password that breaks the policy and says which rule failed', async () => {
        const { user, dialog } = await openDialog();

        await user.type(within(dialog).getByLabelText('Current Password'), 'test123');
        // 11 characters: the length rule is reported first.
        await user.type(within(dialog).getByLabelText('New Password'), 'NoNumberAb!');
        await user.type(within(dialog).getByLabelText('Confirm New Password'), 'NoNumberAb!');
        await user.click(within(dialog).getByRole('button', { name: /update password/i }));

        expect(
            await within(dialog).findByText('Password must be at least 12 characters long'),
        ).toBeTruthy();
        expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    });

    it('marks each rule as it is satisfied', async () => {
        const { user, dialog } = await openDialog();

        await user.type(within(dialog).getByLabelText('New Password'), 'NewSecurePass1!');

        const requirements = within(dialog).getByRole('list', { name: 'Password requirements' });
        expect(within(requirements).getAllByText('- met')).toHaveLength(5);
    });

    it('posts the two passwords to the change-password endpoint and closes on success', async () => {
        const { user, dialog } = await openDialog();

        await user.type(within(dialog).getByLabelText('Current Password'), 'test123');
        await user.type(within(dialog).getByLabelText('New Password'), 'NewSecurePass1!');
        await user.type(within(dialog).getByLabelText('Confirm New Password'), 'NewSecurePass1!');
        await user.click(within(dialog).getByRole('button', { name: /update password/i }));

        await waitFor(() => {
            expect(vi.mocked(fetch)).toHaveBeenCalledWith(
                '/api/user/change-password',
                expect.objectContaining({ method: 'POST', credentials: 'include' }),
            );
        });

        const [, init] = vi.mocked(fetch).mock.calls[0];
        expect(JSON.parse(init!.body as string)).toEqual({
            currentPassword: 'test123',
            newPassword: 'NewSecurePass1!',
            confirmPassword: 'NewSecurePass1!',
        });

        await waitFor(() => {
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });
        expect(toastMock).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Password updated', variant: 'success' }),
        );
    });

    it('shows the server reason when the current password is wrong', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(() =>
                Promise.resolve({
                    ok: false,
                    status: 400,
                    json: async () => ({}),
                    text: async () => JSON.stringify({ message: 'Current password is incorrect' }),
                } as Response),
            ),
        );

        const { user, dialog } = await openDialog();

        await user.type(within(dialog).getByLabelText('Current Password'), 'wrong-password');
        await user.type(within(dialog).getByLabelText('New Password'), 'NewSecurePass1!');
        await user.type(within(dialog).getByLabelText('Confirm New Password'), 'NewSecurePass1!');
        await user.click(within(dialog).getByRole('button', { name: /update password/i }));

        await waitFor(() => {
            expect(toastMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    title: 'Could not change password',
                    description: 'Current password is incorrect',
                    variant: 'destructive',
                }),
            );
        });

        // The dialog stays open so the operator can correct the typo without retyping both.
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
});

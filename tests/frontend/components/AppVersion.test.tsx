import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { AppVersion } from '@/components/Layout/AppVersion';
import { environmentInfo } from '@shared/environment';

/**
 * The version shown next to the environment badge and under the login card is the answer to
 * "which release are you running?" on a support call. It must come from the server that served
 * the page (one build serves staging and production), and it must never render an empty `v`.
 */

const environmentState = vi.hoisted(() => ({
    value: {
        info: {} as unknown,
        host: 'localhost:5002',
        version: null as string | null,
        isLoading: false,
        isError: false,
    },
}));

vi.mock('@/hooks/use-environment', () => ({
    useEnvironment: () => environmentState.value,
}));

afterEach(() => {
    cleanup();
    environmentState.value = { ...environmentState.value, version: null, isLoading: false };
});

describe('AppVersion', () => {
    it('prints the release the server reports, in the tag form', () => {
        environmentState.value = { ...environmentState.value, version: '1.0.7' };

        render(<AppVersion />);

        const version = screen.getByTestId('app-version');
        expect(version).toHaveTextContent('v1.0.7');
        expect(version).toHaveAttribute('title', 'Release v1.0.7');
    });

    it('renders nothing while the answer is in flight', () => {
        environmentState.value = { ...environmentState.value, version: '1.0.7', isLoading: true };

        render(<AppVersion />);

        expect(screen.queryByTestId('app-version')).toBeNull();
    });

    it('renders nothing when the server reports no version, rather than a bare "v"', () => {
        environmentState.value = { ...environmentState.value, version: null };

        render(<AppVersion />);

        expect(screen.queryByTestId('app-version')).toBeNull();
    });

    it('lets the caller place it (header vs login footer) without losing the value', () => {
        environmentState.value = { ...environmentState.value, version: '2.0.0' };

        render(<AppVersion className="block text-center" />);

        expect(screen.getByTestId('app-version')).toHaveTextContent('v2.0.0');
    });
});

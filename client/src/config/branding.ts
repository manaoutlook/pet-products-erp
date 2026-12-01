/**
 * Product branding shown on documents the customer keeps: the receipt preview, the print
 * window and the downloaded PDF.
 *
 * AI Agent Note: these strings used to be hard-coded once per output inside
 * client/src/components/POS/ReceiptPrinter.tsx, so the three outputs drifted - the
 * downloaded PDF still printed a different domain from the receipt the cashier saw on
 * screen. Import from here; never re-type the domain in a template literal.
 *
 * This is NOT the company letterhead. The company name, registered address, delivery
 * address and tax ID printed in the header of every document come from the single `company`
 * row via `useCompanyInfo()` / `components/company/CompanyHeader.tsx` - putting them here
 * would be a second source of truth that the database could never correct.
 */
export const BRAND_NAME = 'Smart ERP';

/** Printed as the footer line of every receipt. No scheme - the receipt is on paper. */
export const BRAND_WEBSITE = 'www.smarterp.com';

/**
 * Logo files. They live in client/public/brand/ and Vite serves that folder from the site
 * root, so these are root-relative URLs both in `vite dev` and in the build.
 *
 * The master copies and the generator are in docs/brand/ - regenerate there and copy into
 * client/public/brand/; never hand-edit the file the app loads.
 *
 * BRAND_LOGO_MARK is the full-colour mark and it is the one the UI uses, on light and dark
 * surfaces alike: the dark sidebar puts it on a white plate rather than switching to
 * BRAND_LOGO_MARK_REVERSED, so the brand keeps its colour instead of going flat white.
 * The reversed cut is for surfaces that cannot take a plate - a dark email header, a
 * solid-ink banner, a photo overlay.
 */
export const BRAND_LOGO_MARK = '/brand/smarterp-mark.svg';
export const BRAND_LOGO_MARK_REVERSED = '/brand/smarterp-mark-reversed.svg';

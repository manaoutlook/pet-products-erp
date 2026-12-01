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
 * The sidebar sits on white in light mode and on near-black navy in dark mode, so it needs
 * BOTH cuts: the full-colour mark is unreadable on the dark sidebar and the all-white
 * reversed cut is invisible on the light one.
 */
export const BRAND_LOGO_MARK = '/brand/smarterp-mark.svg';
export const BRAND_LOGO_MARK_REVERSED = '/brand/smarterp-mark-reversed.svg';

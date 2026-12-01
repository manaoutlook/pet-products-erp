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
 * The artwork is raster now: the customer supplied a 2000x2000 PNG, and that PNG is the
 * master (docs/brand/source/SmartERP-Logo.png). docs/brand/src/render_icons.py is the only
 * thing allowed to write the files below - it cuts the master into the mark, the lockup and
 * the favicon sizes. Replace the master and re-run it; never resize one of these by hand, or
 * the favicon and the sidebar logo stop matching.
 *
 * BRAND_LOGO_MARK is the full-colour mark on a transparent background, so it sits on the
 * light surface and on the white plate the dark sidebar gives it. There is no reversed cut
 * any more: the previous one-colour SVG was a different drawing, and a mono or reversed
 * version of THIS artwork has to be traced as vectors before it can go on solid ink, on a
 * dark email header or over photography.
 */
export const BRAND_LOGO_MARK = '/brand/smarterp-mark.png';

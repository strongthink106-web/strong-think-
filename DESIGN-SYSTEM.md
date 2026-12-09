# Design System — Strong Think Mastermind

Status: Phase 2 marketing website visual foundation implemented; store editor and full theme design systems remain future work.

## Brand direction

Premium, dependable, modern and commercially focused. Communicate clarity and control rather than technical complexity. Brand statement: Build Smart. Automate More. Grow Together.

## Experience principles

- Mobile-first and usable on low-to-mid-range Android phones.
- Clear hierarchy, generous spacing, readable typography and deliberate contrast.
- Use real product photography and theme-specific art direction; abstract placeholders are not final store previews.
- Motion explains state and guides attention; it must not delay navigation.
- Important actions always show success, failure or pending state.
- Forms validate near the affected field and preserve correctable input.
- Keep storefront purchase flows simple, especially COD checkout.

## Product interface boundaries

1. Marketing website: service explanation, trust, examples, pricing and conversion.
2. Theme preview/editor: actual storefront preview at desktop and mobile sizes.
3. Client dashboard: products, stock, orders, customers, theme, Sheets and subscription.
4. Owner Super Admin: platform-wide stores, subscriptions, security and operations.
5. Storefront: customer-facing shopping, separate from admin screens.

## Theme engine constraints

- Theme identity and business data are separate.
- A theme is a versioned presentation package driven by validated configuration.
- Store customization uses a validated JSON schema; no arbitrary customer JavaScript or executable HTML.
- Publish creates a versioned snapshot; draft edits do not mutate the live storefront.
- Switching themes preserves products, orders, customers, stock, settings and integration references.
- Each of the first ten themes has distinct layout, typography, imagery and interactions, not merely a new color palette.

## Accessibility and quality

Target WCAG 2.2 AA where practical: keyboard operation, visible focus, semantic controls, alt text, sufficient contrast, reduced-motion support and clear errors. Test narrow mobile viewports and desktop.

## Visual tokens

The Phase 2 marketing site establishes CSS tokens for ink, paper, muted text, borders, lime accent, typography and content width in apps/web/styles.css. It includes responsive breakpoints, visible focus styles and reduced-motion support. Future dashboard and storefront surfaces should extend the semantic token approach rather than copy isolated marketing styles.

## Interactive demo storefront (Phase 2)

A static, sample-data storefront preview is available at apps/web/store-preview.html. The theme query parameter selects one of ten business directions. Each direction has its own sample catalog, visual tokens, copy and product category labels. The demo supports browsing, search, sorting, product details, an in-memory cart and a clearly labeled non-persistent checkout simulation. It does not call the API, persist customer data, accept payments or create orders. It is a demonstration surface, not the production theme engine; Phase 4 still owns the complete theme package and later phases own real store data and routing.

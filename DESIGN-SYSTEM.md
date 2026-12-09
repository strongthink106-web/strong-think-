# Design System — Strong Think Mastermind

Status: Principles and implementation constraints only. Visual design begins in Phase 2.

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

Phase 2 defines semantic CSS custom properties for color, type, spacing, radius, shadow, content width, elevation, focus ring and motion. Use semantic roles such as surface, text, muted, border, primary, success, warning and danger instead of scattered hard-coded values.

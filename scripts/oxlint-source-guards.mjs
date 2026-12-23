/**
 * oxlint plugin: `guards/no-restricted-syntax`.
 *
 * oxlint has no built-in equivalent of ESLint's `no-restricted-syntax`, which
 * every structural guard in `oxlint.config.mjs` is written for. It does run
 * esquery selectors as plugin visitor keys, so this only registers each one.
 *
 * Options are `{ selector, message }` objects, as in ESLint.
 */

const noRestrictedSyntax = {
  meta: { type: 'problem', schema: { type: 'array' } },
  create(context) {
    const visitors = {};
    for (const { selector, message } of context.options) {
      const previous = visitors[selector];
      visitors[selector] = node => {
        previous?.(node);
        context.report({ node, message });
      };
    }
    return visitors;
  },
};

export default {
  meta: { name: 'guards' },
  rules: { 'no-restricted-syntax': noRestrictedSyntax },
};

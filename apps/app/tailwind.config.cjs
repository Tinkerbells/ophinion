const { light, spacing, radii, typography } = require('@ophinion/ui/tokens');
const px = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v + 'px']));
const fontStack = (value) => value.split(',').map((font) => font.trim());
const fontSizes = {
  caption: typography.fontSize.caption,
  label: typography.fontSize.label,
  body: typography.fontSize.body,
  large: typography.fontSize.bodyLarge,
  title: typography.fontSize.title,
};
const lineHeights = {
  caption: typography.lineHeight.caption,
  label: typography.lineHeight.label,
  body: typography.lineHeight.body,
  large: typography.lineHeight.bodyLarge,
  title: typography.lineHeight.title,
};
module.exports = {
  darkMode: 'class',
  content: [
    './app/**/*.{tsx,ts}',
    './src/**/*.{tsx,ts}',
    './stories/**/*.{tsx,ts}',
    './.storylite/**/*.{tsx,ts}',
    '../../packages/ui/src/**/*.{tsx,ts}',
  ],
  presets: [require('nativewind/preset')],
  theme: {
    spacing: px(spacing),
    extend: {
      borderRadius: px(radii),
      colors: Object.fromEntries(Object.keys(light).map((k) => [k, 'var(--' + k + ')'])),
      fontFamily: {
        sans: fontStack(typography.fontFamily.sans),
        mono: fontStack(typography.fontFamily.mono),
      },
      fontSize: Object.fromEntries(
        Object.entries(fontSizes).map(([key, size]) => [
          key,
          [size + 'px', { lineHeight: lineHeights[key] + 'px' }],
        ]),
      ),
      fontWeight: typography.fontWeight,
    },
  },
};

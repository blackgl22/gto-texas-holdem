/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        felt: {
          950: '#071410',
          900: '#0b221a',
          800: '#103528',
          700: '#174d3b',
        },
        rail: {
          900: '#15181e',
          800: '#1d222b',
          700: '#2a313d',
        },
      },
      boxShadow: {
        table: '0 24px 64px rgba(0, 0, 0, 0.72), inset 0 0 60px rgba(0, 0, 0, 0.65)',
        seat: '0 8px 24px rgba(0, 0, 0, 0.55)',
      },
    },
  },
  plugins: [],
};

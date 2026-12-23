/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        studio: {
          bg: '#0b0d12',
          panel: '#12151e',
          card: '#171b26',
          hover: '#1e2433',
          border: '#262d3f',
          accent: '#6366f1',
          accentHover: '#818cf8',
        },
      },
    },
  },
  plugins: [],
}

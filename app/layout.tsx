import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import '@fontsource-variable/manrope'
import '@fontsource/instrument-serif/400.css'
import 'katex/dist/katex.min.css'
import '../src/styles.css'

export const metadata: Metadata = {
  title: 'Study AI · Your learning workspace',
  description: 'A personal learning workspace for adaptive tutoring, revision and practice.',
}
export const viewport: Viewport = { themeColor: '#faf8f1' }

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>
}

import { lazy, Suspense } from 'react'

const Page1 = lazy(() => import('./Page1.jsx'))

export default function Page1Lazy() {
  return (
    <Suspense fallback={<p style={{ padding: 16 }}>加载中…</p>}>
      <Page1 />
    </Suspense>
  )
}

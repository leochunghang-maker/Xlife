import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { migrateInlinePhotos, sweepOrphanPhotos } from './lib/photoStore'

// Move any legacy inline photos out of localStorage before the app reads it.
// Bounded so a slow photo store can never block startup; the migration skips
// any key the app changes meanwhile and retries on the next launch.
const migration = migrateInlinePhotos().catch((error) => {
  console.warn('[xlife] photo migration skipped', error)
})
// Sweep only after migration finishes so a mid-migration save cannot be
// treated as an orphan. Do not block first paint on the sweep.
migration.finally(() => {
  sweepOrphanPhotos().catch(() => {})
})
const timeout = new Promise((resolve) => setTimeout(resolve, 4000))

Promise.race([migration, timeout]).finally(() => {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})

'use client'

import { usePascalI18n } from '@pascal-app/core'
import { Component, type ReactNode } from 'react'

export class ViewerErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return <ViewerFailed />
  }
}

function ViewerFailed() {
  const i18n = usePascalI18n()
  return (
    <div className="flex h-full w-full items-center justify-center p-6 text-center">
      <p className="max-w-sm text-neutral-600 text-sm">
        {i18n._({
          id: 'app.viewerErrorBoundary.couldNotBeShown',
          message:
            'This project could not be shown in 3D here. Try a browser with hardware acceleration turned on.',
        })}
      </p>
    </div>
  )
}

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type * as Nanostores from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $notifications } from '@/store/notifications'
import type { DesktopCloudAgent, DesktopCloudDiscoverResult, DesktopCloudOrg } from '@/global'
import type { ProfileInfo } from '@/types/hermes'

const { profiles } = vi.hoisted(() => {
  const { atom } = require('nanostores') as typeof Nanostores

  return {
    profiles: atom<ProfileInfo[]>([])
  }
})

const getConnectionConfig = vi.fn()
const saveConnectionConfig = vi.fn()
const applyConnectionConfig = vi.fn()
const cloudStatus = vi.fn()
const cloudDiscover = vi.fn()
const cloudAgentSignIn = vi.fn()
const cloudLogin = vi.fn()
const cloudLogout = vi.fn()

vi.mock('@/store/profile', () => ({
  $profiles: profiles,
  refreshActiveProfile: vi.fn()
}))

import { GatewaySettings } from './gateway-settings'

const baseConnection = {
  cloudOrg: '',
  envOverride: false,
  mode: 'local' as const,
  remoteAuthMode: 'token' as const,
  remoteOauthConnected: false,
  remoteTokenPreview: null,
  remoteTokenSet: false,
  remoteUrl: ''
}

function makeOrg(slug: string): DesktopCloudOrg {
  return {
    id: slug,
    isPersonal: false,
    name: slug.toUpperCase(),
    role: 'OWNER',
    slug
  }
}

function makeAgent(id: string, name: string, dashboardUrl: string): DesktopCloudAgent {
  return {
    dashboardGatewayState: 'active',
    dashboardUrl,
    id,
    name,
    status: 'running'
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, reject, resolve }
}

beforeEach(() => {
  profiles.set([
    {
      has_env: false,
      is_default: true,
      model: null,
      name: 'default',
      path: '/tmp/hermes',
      provider: null,
      skill_count: 0
    },
    {
      has_env: false,
      is_default: false,
      model: null,
      name: 'work',
      path: '/tmp/hermes/profiles/work',
      provider: null,
      skill_count: 0
    },
    {
      has_env: false,
      is_default: false,
      model: null,
      name: 'personal',
      path: '/tmp/hermes/profiles/personal',
      provider: null,
      skill_count: 0
    }
  ])

  cloudStatus.mockResolvedValue({
    portalBaseUrl: 'https://portal.nousresearch.com',
    signedIn: true
  })
  cloudLogin.mockResolvedValue({ portalBaseUrl: 'https://portal.nousresearch.com', signedIn: true, ok: true })
  cloudLogout.mockResolvedValue({ portalBaseUrl: 'https://portal.nousresearch.com', signedIn: false, ok: true })
  cloudAgentSignIn.mockResolvedValue({ baseUrl: 'https://agent-b.example.com', connected: true })
  saveConnectionConfig.mockResolvedValue(baseConnection)
  $notifications.set([])
  applyConnectionConfig.mockImplementation(async payload => ({
    ...baseConnection,
    ...payload
  }))

  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: {
      applyConnectionConfig,
      cloud: {
        agentSignIn: cloudAgentSignIn,
        discover: cloudDiscover,
        login: cloudLogin,
        logout: cloudLogout,
        status: cloudStatus
      },
      getConnectionConfig,
      saveConnectionConfig
    }
  })
})

afterEach(() => {
  cleanup()
  $notifications.set([])
  vi.clearAllMocks()
})

describe('GatewaySettings cloud scope isolation (DESK-02)', () => {
  it('switches from org-a cloud scope to work (org-b) without leaking org-a discovery or locking the UI', async () => {
    getConnectionConfig.mockImplementation(async (profile?: string | null) => {
      if (profile === 'work') {
        return {
          ...baseConnection,
          cloudOrg: 'org-b',
          mode: 'cloud',
          profile: 'work',
          remoteAuthMode: 'oauth',
          remoteUrl: ''
        }
      }

      return {
        ...baseConnection,
        cloudOrg: 'org-a',
        mode: 'cloud',
        remoteAuthMode: 'oauth',
        remoteUrl: 'https://agent-a.example.com'
      }
    })

    cloudDiscover.mockImplementation(async (org?: string): Promise<DesktopCloudDiscoverResult> => {
      if (org === 'org-b') {
        return {
          agents: [makeAgent('agent-b', 'Agent in org-b', 'https://agent-b.example.com')],
          org: makeOrg('org-b')
        }
      }

      return {
        agents: [makeAgent('agent-a', 'Agent in org-a', 'https://agent-a.example.com')],
        org: makeOrg('org-a')
      }
    })

    render(<GatewaySettings />)

    expect(await screen.findByText('Agent in org-a')).toBeTruthy()
    expect(cloudDiscover).toHaveBeenCalledWith('org-a')
    cloudDiscover.mockClear()

    // Switch to the 'work' profile scope (cloudOrg: 'org-b')
    fireEvent.click(screen.getByRole('button', { name: 'work' }))

    await waitFor(() => expect(getConnectionConfig).toHaveBeenLastCalledWith('work'))
    expect(await screen.findByText('Agent in org-b')).toBeTruthy()
    expect(screen.queryByText('Agent in org-a')).toBeNull()

    // Switching scopes must NOT re-query org-a and must discover org-b
    expect(cloudDiscover).not.toHaveBeenCalledWith('org-a')
    expect(cloudDiscover).toHaveBeenCalledWith('org-b')

    // Connecting an agent on the new scope persists org-b (never stale org-a)
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() =>
      expect(applyConnectionConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          cloudOrg: 'org-b',
          mode: 'cloud',
          profile: 'work',
          remoteUrl: 'https://agent-b.example.com'
        })
      )
    )
  })

  it('drops slow in-flight org-a discovery responses when switching to work (org-b)', async () => {
    const slowOrgADiscover = deferred<DesktopCloudDiscoverResult>()
    const workConfigDeferred = deferred<Record<string, unknown>>()

    getConnectionConfig.mockImplementation((profile?: string | null) => {
      if (profile === 'work') {
        return workConfigDeferred.promise
      }

      return Promise.resolve({
        ...baseConnection,
        cloudOrg: 'org-a',
        mode: 'cloud',
        remoteAuthMode: 'oauth',
        remoteUrl: ''
      })
    })

    cloudDiscover.mockImplementation((org?: string) => {
      if (org === 'org-b') {
        return Promise.resolve({
          agents: [makeAgent('agent-b', 'Agent in org-b', 'https://agent-b.example.com')],
          org: makeOrg('org-b')
        })
      }

      return slowOrgADiscover.promise
    })

    render(<GatewaySettings />)

    await waitFor(() => expect(cloudDiscover).toHaveBeenCalledWith('org-a'))

    // Switch to 'work' while org-a discovery is still in flight
    fireEvent.click(screen.getByRole('button', { name: 'work' }))

    workConfigDeferred.resolve({
      ...baseConnection,
      cloudOrg: 'org-b',
      mode: 'cloud',
      profile: 'work',
      remoteAuthMode: 'oauth',
      remoteUrl: ''
    })

    expect(await screen.findByText('Agent in org-b')).toBeTruthy()

    // Late resolution from the superseded org-a request must not overwrite org-b UI
    slowOrgADiscover.resolve({
      agents: [makeAgent('agent-a', 'Agent in org-a', 'https://agent-a.example.com')],
      org: makeOrg('org-a')
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(screen.getByText('Agent in org-b')).toBeTruthy()
    expect(screen.queryByText('Agent in org-a')).toBeNull()
  })

  it('does not trigger redundant org-a discovery when switching from cloud scope to local scope', async () => {
    const localConfigDeferred = deferred<Record<string, unknown>>()

    getConnectionConfig.mockImplementation((profile?: string | null) => {
      if (profile === 'personal') {
        return localConfigDeferred.promise
      }

      return Promise.resolve({
        ...baseConnection,
        cloudOrg: 'org-a',
        mode: 'cloud',
        remoteAuthMode: 'oauth',
        remoteUrl: ''
      })
    })

    cloudDiscover.mockResolvedValue({
      agents: [makeAgent('agent-a', 'Agent in org-a', 'https://agent-a.example.com')],
      org: makeOrg('org-a')
    })

    render(<GatewaySettings />)

    expect(await screen.findByText('Agent in org-a')).toBeTruthy()
    cloudDiscover.mockClear()

    // Switch from cloud scope to a local/inherit profile scope
    fireEvent.click(screen.getByRole('button', { name: 'personal' }))

    localConfigDeferred.resolve({
      ...baseConnection,
      cloudOrg: '',
      mode: 'local',
      profile: 'personal'
    })

    expect(await screen.findByText('Use default gateway')).toBeTruthy()
    expect(cloudDiscover).not.toHaveBeenCalled()
  })

  it('does not lock loadedScope when getConnectionConfig fails for a profile and allows switching to Cloud mode', async () => {
    getConnectionConfig.mockImplementation(async (profile?: string | null) => {
      if (profile === 'work') {
        throw new Error('failed to load work config')
      }

      return {
        ...baseConnection,
        cloudOrg: '',
        mode: 'local'
      }
    })

    cloudDiscover.mockResolvedValue({
      agents: [makeAgent('agent-b', 'Agent in org-b', 'https://agent-b.example.com')],
      org: makeOrg('org-b')
    })

    render(<GatewaySettings />)

    expect(await screen.findByText('Local gateway')).toBeTruthy()

    // Switch to 'work' whose config load rejects -> error surfaces, loadedScope still settles
    fireEvent.click(screen.getByRole('button', { name: 'work' }))

    await waitFor(() => expect(getConnectionConfig).toHaveBeenLastCalledWith('work'))
    await waitFor(() =>
      expect(
        $notifications.get().some(n => n.kind === 'error' && n.message.includes('failed to load work config'))
      ).toBe(true)
    )
    expect(cloudStatus).not.toHaveBeenCalled()
    expect(cloudDiscover).not.toHaveBeenCalled()

    // Manually switch to Cloud mode on the same profile: must not be deadlocked
    fireEvent.click(screen.getByRole('button', { name: /Hermes Cloud/i }))

    await waitFor(() => expect(cloudStatus).toHaveBeenCalled())
    await waitFor(() => expect(cloudDiscover).toHaveBeenCalled())
    expect(await screen.findByText('Agent in org-b')).toBeTruthy()
  })
})

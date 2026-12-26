import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./db/environments', () => ({ getWorkspacePlacementEnv: vi.fn() }))
vi.mock('./env-gateway/registry', () => ({ openControlStream: vi.fn() }))
vi.mock('../../../internal/env-tunnel', () => ({ callControl: vi.fn() }))

const mount = vi.hoisted(() => vi.fn())
vi.mock('@grpc/grpc-js', async (importOriginal) => ({
  ...(await importOriginal<typeof grpc>()),
  loadPackageDefinition: () => ({
    afs: {
      ControllerService: class {},
      FuseService: class {
        Mount = mount
      },
    },
  }),
}))

import * as grpc from '@grpc/grpc-js'
import { callControl } from '../../../internal/env-tunnel'
import { ensureMountedAtWorkspace } from './afs'
import { openControlStream } from './env-gateway/registry'

const local = { environmentId: 'builtin', isBuiltin: true }
const remote = { environmentId: 'env1', isBuiltin: false }

/** What the workspace's afs-fuse answers a Mount with; null mounts. */
function answer(error: Partial<grpc.ServiceError> | null) {
  mount.mockImplementation((_req, callback) => callback(error, {}))
}

beforeEach(() => {
  mount.mockReset()
  answer(null)
  vi.mocked(openControlStream).mockReturnValue({} as never)
})

const ensure = (env: typeof local) =>
  ensureMountedAtWorkspace(env, 'ws1', 'dir1', 'ak1', 'team', false)

describe('ensureMountedAtWorkspace', () => {
  it('mounts a folder that is not mounted', async () => {
    await ensure(local)
    expect(mount).toHaveBeenCalledTimes(1)
  })

  it('is fine with one that is already mounted', async () => {
    answer({ code: grpc.status.ALREADY_EXISTS, message: '6 ALREADY_EXISTS: already mounted' })
    await expect(ensure(local)).resolves.toBeUndefined()
  })

  it('is fine with one that is already mounted on a remote environment', async () => {
    vi.mocked(callControl).mockResolvedValue({ error: '6 ALREADY_EXISTS: already mounted at x' })
    await expect(ensure(remote)).resolves.toBeUndefined()
  })

  it('fails on any other error', async () => {
    answer({ code: grpc.status.PERMISSION_DENIED, message: '7 PERMISSION_DENIED: no' })
    await expect(ensure(local)).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED })
    vi.mocked(callControl).mockResolvedValue({ error: '14 UNAVAILABLE: down' })
    await expect(ensure(remote)).rejects.toThrow('UNAVAILABLE')
  })
})

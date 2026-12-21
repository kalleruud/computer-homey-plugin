import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { NetworkInterfaceInfo } from 'node:os'
import * as actualOs from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PublicKeyAuthMethod } from 'ssh2'
import { utils as sshUtils } from 'ssh2'

process.env.DEBUG = '1'

type TcpOutcome = 'connect' | 'timeout' | 'error'

type PingError = Error & {
  code?: string
}

type SshScenario = {
  keepOpen?: boolean
  execute?: (command: string) => string
  hang?: boolean
  closeCode?: number | null | undefined
  connectError?: Error
  execError?: Error
  stderrChunks?: string[]
  stdoutChunks?: string[]
  streamError?: Error
}

type TimerEntry = {
  callback: () => void | Promise<void>
  id: symbol
  ms: number
}

type RecordedPacket = {
  address: string
  packet: Buffer
  port: number
}

type SshConnectConfig = {
  host: string
  keepaliveCountMax: number
  keepaliveInterval: number
  password?: string
  privateKey?: string
  passphrase?: string
  authHandler?: PublicKeyAuthMethod[]
  port: number
  readyTimeout: number
  username: string
}

type SshExecCall = {
  command: string
  options: {
    pty: boolean
  }
}

type FakeFlowRunListener = (
  args: unknown,
  state?: unknown
) => Promise<unknown> | unknown

type FakeActionOrConditionCard = {
  registerRunListener: (
    listener: FakeFlowRunListener
  ) => FakeActionOrConditionCard
  runListener?: FakeFlowRunListener
}

type FakeTriggerCard = FakeActionOrConditionCard & {
  calls: Array<{ device: unknown; tokens?: object }>
  trigger: (device: unknown, tokens?: object) => Promise<void>
}

type RuntimeState = {
  bindCount: number
  boundSockets: number
  broadcastCalls: boolean[]
  defaultUuid: string
  destroyedSockets: number
  dgramSendError?: Error
  dgramFailingAddresses: string[]
  ipChecks: string[]
  networkInterfaces: Record<string, NetworkInterfaceInfo[]>
  pingCalls: Array<{
    args: string[]
    file: string
  }>
  nativePingCalls: string[]
  nativePingOutcomes: Array<boolean | Error>
  pingOutcomes: Array<PingError | null>
  sentPackets: RecordedPacket[]
  setTimeoutValues: number[]
  sshConnectConfigs: SshConnectConfig[]
  sshEndCount: number
  sshExecCalls: SshExecCall[]
  sshScenarios: SshScenario[]
  sshWrites: string[]
  tcpCalls: Array<{
    host: string
    port: number
  }>
  tcpOutcomes: TcpOutcome[]
}

const sshTimers = new Map<symbol, { callback: () => void; ms: number }>()

const runtime: RuntimeState = {
  bindCount: 0,
  boundSockets: 0,
  broadcastCalls: [],
  defaultUuid: 'uuid-1',
  destroyedSockets: 0,
  dgramFailingAddresses: [],
  ipChecks: [],
  networkInterfaces: {},
  pingCalls: [],
  nativePingCalls: [],
  nativePingOutcomes: [],
  pingOutcomes: [],
  sentPackets: [],
  setTimeoutValues: [],
  sshConnectConfigs: [],
  sshEndCount: 0,
  sshExecCalls: [],
  sshScenarios: [],
  sshWrites: [],
  tcpCalls: [],
  tcpOutcomes: [],
}

function ipv4Interface(address: string, netmask: string): NetworkInterfaceInfo {
  return {
    address,
    cidr: null,
    family: 'IPv4',
    internal: false,
    mac: '02:00:00:00:00:01',
    netmask,
  }
}

function resetRuntime() {
  runtime.bindCount = 0
  runtime.boundSockets = 0
  runtime.broadcastCalls = []
  runtime.defaultUuid = 'uuid-1'
  runtime.destroyedSockets = 0
  runtime.dgramSendError = undefined
  runtime.dgramFailingAddresses = []
  runtime.ipChecks = []
  runtime.networkInterfaces = {}
  runtime.pingCalls = []
  runtime.nativePingCalls = []
  runtime.nativePingOutcomes = []
  runtime.pingOutcomes = []
  runtime.sentPackets = []
  runtime.setTimeoutValues = []
  runtime.sshConnectConfigs = []
  runtime.sshEndCount = 0
  runtime.sshExecCalls = []
  runtime.sshScenarios = []
  runtime.sshWrites = []
  runtime.tcpCalls = []
  runtime.tcpOutcomes = []
}

function isIPv4(value: string): number {
  runtime.ipChecks.push(value)

  const octets = value.split('.')
  if (octets.length !== 4) {
    return 0
  }

  const numbers = octets.map(Number)
  if (
    numbers.some(number => Number.isNaN(number) || number < 0 || number > 255)
  ) {
    return 0
  }

  return 4
}

class FakeNetSocket extends EventEmitter {
  override once(
    event: 'connect' | 'timeout' | 'error',
    listener: () => void
  ): this {
    return super.once(event, listener)
  }

  connect(port: number, host: string) {
    runtime.tcpCalls.push({ host, port })
    const outcome = runtime.tcpOutcomes.shift() ?? 'connect'

    queueMicrotask(() => {
      this.emit(outcome)
    })
  }

  destroy() {
    runtime.destroyedSockets += 1
  }

  setTimeout(ms: number) {
    runtime.setTimeoutValues.push(ms)
  }
}

class FakeDgramSocket extends EventEmitter {
  bind(callback: () => void) {
    runtime.bindCount += 1
    runtime.boundSockets += 1
    queueMicrotask(callback)
  }

  close() {
    runtime.boundSockets -= 1
  }

  send(
    packet: Buffer,
    port: number,
    address: string,
    callback: (error?: Error | null) => void
  ) {
    runtime.sentPackets.push({
      address,
      packet: Buffer.from(packet),
      port,
    })

    queueMicrotask(() => {
      callback(
        runtime.dgramFailingAddresses.includes(address)
          ? new Error(`send to ${address} failed`)
          : runtime.dgramSendError
      )
    })
  }

  setBroadcast(enabled: boolean) {
    runtime.broadcastCalls.push(enabled)
  }
}

class FakeSshStream extends EventEmitter {
  end() {}
  stderr = new EventEmitter()

  write(data: string) {
    runtime.sshWrites.push(data)
  }
}

class FakeSshClient extends EventEmitter {
  static latest: FakeSshClient
  lastStream: FakeSshStream | undefined
  private scenario: SshScenario | undefined

  connect(config: SshConnectConfig) {
    FakeSshClient.latest = this
    runtime.sshConnectConfigs.push(config)
    this.scenario = runtime.sshScenarios.shift() ?? { closeCode: 0 }

    queueMicrotask(() => {
      if (this.scenario?.hang) return
      if (this.scenario?.connectError) {
        this.emit('error', this.scenario.connectError)
        return
      }

      this.emit('ready')
    })
  }

  end() {
    runtime.sshEndCount += 1
  }

  exec(
    command: string,
    options: { pty: boolean },
    callback: (error?: Error | null, stream?: FakeSshStream) => void
  ) {
    runtime.sshExecCalls.push({ command, options })

    if (this.scenario?.execError) {
      queueMicrotask(() => {
        callback(this.scenario?.execError)
      })
      return
    }

    const stream = new FakeSshStream()
    this.lastStream = stream
    callback(undefined, stream)

    queueMicrotask(() => {
      if (this.scenario?.streamError) {
        stream.emit('error', this.scenario.streamError)
        return
      }

      for (const chunk of this.scenario?.execute
        ? [this.scenario.execute(command)]
        : (this.scenario?.stdoutChunks ?? [])) {
        stream.emit('data', Buffer.from(chunk))
      }

      for (const chunk of this.scenario?.stderrChunks ?? []) {
        stream.stderr.emit('data', Buffer.from(chunk))
      }

      if (this.scenario?.keepOpen) return
      const scenario = this.scenario
      const closeCode =
        scenario === undefined
          ? 0
          : 'closeCode' in scenario
            ? scenario.closeCode
            : 0
      stream.emit('close', closeCode)
    })
  }
}

type FakeSettings = Record<string, unknown>

type FakeHomeyRuntime = {
  __: (key: string) => string
  clearInterval: (id: symbol) => void
  clearTimeout: (id: symbol) => void
  intervals: Map<symbol, TimerEntry>
  setInterval: (callback: () => void | Promise<void>, ms: number) => symbol
  setTimeout: (callback: () => void | Promise<void>, ms: number) => symbol
  timeouts: Map<symbol, TimerEntry>
}

const testTranslations = {
  errors: {
    computerIpInvalid: 'Computer IP must be a valid IPv4 address.',
    computerMacInvalid: 'Computer MAC must be a valid MAC address.',
    sshPortInvalid: 'SSH port must be between 1 and 65535.',
    sshUsernameRequired:
      'SSH username is required for shutdown and SSH power-on.',
    sshPasswordRequired:
      'SSH password is required for shutdown and SSH power-on.',
    wakeOnLanSendFailed: 'Failed to send the Wake-on-LAN packet.',
    powerOnOverSshFailed: 'Failed to turn on the computer over SSH.',
    shutdownOverSshFailed: 'Failed to shut down the computer over SSH.',
    customCommandNotAllowed:
      'This command contains a word that is not allowed for safety reasons.',
  },
  warnings: {
    sshUnavailable: 'Computer is reachable, but SSH is unavailable.',
  },
} as const

function resolveTranslation(key: string): string {
  const value = key.split('.').reduce<unknown>((current, part) => {
    if (typeof current !== 'object' || current === null) {
      return undefined
    }

    return (current as Record<string, unknown>)[part]
  }, testTranslations)

  return typeof value === 'string' ? value : key
}

function createHomeyRuntime(): FakeHomeyRuntime {
  const intervals = new Map<symbol, TimerEntry>()
  const timeouts = new Map<symbol, TimerEntry>()

  return {
    __(key) {
      return resolveTranslation(key)
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    clearTimeout(id) {
      timeouts.delete(id)
    },
    intervals,
    setInterval(callback, ms) {
      const id = Symbol(`interval:${ms.toString()}`)
      intervals.set(id, { callback, id, ms })
      return id
    },
    setTimeout(callback, ms) {
      const id = Symbol(`timeout:${ms.toString()}`)
      timeouts.set(id, { callback, id, ms })
      return id
    },
    timeouts,
  }
}

class FakeApp {
  logs: unknown[][] = []

  log(...args: unknown[]) {
    this.logs.push(args)
  }
}

class FakeDriver {
  devices: unknown[] = []
  homey = {
    flow: {
      getActionCard: (id: string) => this.getActionCard(id),
      getConditionCard: (id: string) => this.getConditionCard(id),
      getTriggerCard: (id: string) => this.getTriggerCard(id),
      getDeviceTriggerCard: (id: string) => this.getDeviceTriggerCard(id),
    },
  }
  actionCards = new Map<string, FakeActionOrConditionCard>()
  conditionCards = new Map<string, FakeActionOrConditionCard>()
  errorCalls: unknown[][] = []
  logs: unknown[][] = []
  turnedOffTriggerCalls: unknown[] = []
  turnedOnTriggerCalls: unknown[] = []
  triggerCards = new Map<string, FakeTriggerCard>()
  uptimeTriggerCalls: Array<{ device: unknown; uptime: number }> = []

  getDevices() {
    return this.devices
  }

  private createRunCard() {
    const card: FakeActionOrConditionCard = {
      registerRunListener: listener => {
        card.runListener = listener
        return card
      },
    }

    return card
  }

  private createTriggerCard() {
    const card: FakeTriggerCard = {
      registerRunListener: listener => {
        card.runListener = listener
        return card
      },
      calls: [],
      trigger: async (device, tokens) => {
        card.calls.push({ device, tokens })
      },
    }

    return card
  }

  getActionCard(id: string) {
    const existingCard = this.actionCards.get(id)
    if (existingCard) {
      return existingCard
    }

    const nextCard = this.createRunCard()
    this.actionCards.set(id, nextCard)
    return nextCard
  }

  getConditionCard(id: string) {
    const existingCard = this.conditionCards.get(id)
    if (existingCard) {
      return existingCard
    }

    const nextCard = this.createRunCard()
    this.conditionCards.set(id, nextCard)
    return nextCard
  }

  getTriggerCard(id: string) {
    const existingCard = this.triggerCards.get(id)
    if (existingCard) {
      return existingCard
    }

    const nextCard = this.createTriggerCard()
    this.triggerCards.set(id, nextCard)
    return nextCard
  }

  getDeviceTriggerCard(id: string) {
    const existingCard = this.triggerCards.get(id)
    if (existingCard) {
      return existingCard
    }

    const nextCard = this.createTriggerCard()
    this.triggerCards.set(id, nextCard)
    return nextCard
  }

  error(...args: unknown[]) {
    this.errorCalls.push(args)
  }

  log(...args: unknown[]) {
    this.logs.push(args)
  }

  triggerComputerTurnedOff(device: unknown) {
    this.turnedOffTriggerCalls.push(device)
  }

  triggerComputerTurnedOn(device: unknown) {
    this.turnedOnTriggerCalls.push(device)
  }

  triggerComputerUptimeChanged(device: unknown, uptime: number) {
    this.uptimeTriggerCalls.push({ device, uptime })
  }
}

class FakeDevice {
  capabilities: string[] = []
  capabilityListeners = new Map<string, () => Promise<void> | void>()
  capabilitySetCalls: Array<{
    capability: string
    value: number | boolean | null
  }> = []
  capabilityValues = new Map<string, number | boolean | null>()
  errorCalls: unknown[][] = []
  homey = createHomeyRuntime()
  logs: unknown[][] = []
  settings: FakeSettings = {}
  unsetWarningCalls = 0
  warning?: string
  warningCalls: string[] = []

  async addCapability(capability: string) {
    if (!this.capabilities.includes(capability)) {
      this.capabilities.push(capability)
    }
  }

  error(...args: unknown[]) {
    this.errorCalls.push(args)
  }

  getCapabilities() {
    return [...this.capabilities]
  }

  getCapabilityValue(capability: string) {
    return this.capabilityValues.get(capability)
  }

  getSettings() {
    return this.settings
  }

  hasCapability(capability: string) {
    return this.capabilities.includes(capability)
  }

  log(...args: unknown[]) {
    this.logs.push(args)
  }

  registerCapabilityListener(
    capability: string,
    listener: () => Promise<void> | void
  ) {
    this.capabilityListeners.set(capability, listener)
  }

  async removeCapability(capability: string) {
    this.capabilities = this.capabilities.filter(
      currentCapability => currentCapability !== capability
    )
  }

  async setCapabilityValue(capability: string, value: number | boolean | null) {
    this.capabilitySetCalls.push({ capability, value })
    this.capabilityValues.set(capability, value)
  }

  async setWarning(warning: string) {
    this.warningCalls.push(warning)
    this.warning = warning
  }

  async unsetWarning() {
    this.unsetWarningCalls += 1
    this.warning = undefined
  }
}

mock.module('homey', () => ({
  default: {
    App: FakeApp,
    Device: FakeDevice,
    Driver: FakeDriver,
  },
}))

mock.module('node:crypto', () => ({
  randomUUID: () => runtime.defaultUuid,
}))

mock.module('@homebridge/node-icmp-ping', () => ({
  ping: async (host: string) => {
    runtime.nativePingCalls.push(host)
    const outcome =
      runtime.nativePingOutcomes.shift() ?? new Error('ICMP unavailable')
    if (outcome instanceof Error) throw outcome
    return { success: outcome, latency: outcome ? 3 : null, message: '' }
  },
}))

mock.module('node:child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    callback: (error: PingError | null) => void
  ) => {
    runtime.pingCalls.push({ args, file })
    queueMicrotask(() => {
      callback(runtime.pingOutcomes.shift() ?? null)
    })
  },
}))

mock.module('node:dgram', () => ({
  createSocket: () => new FakeDgramSocket(),
  default: {
    createSocket: () => new FakeDgramSocket(),
  },
}))

mock.module('node:net', () => ({
  Socket: FakeNetSocket,
  default: {
    Socket: FakeNetSocket,
    isIP: isIPv4,
  },
  isIP: isIPv4,
}))

const fakeNetworkInterfaces = () => runtime.networkInterfaces

mock.module('node:os', () => ({
  ...actualOs,
  default: { ...actualOs, networkInterfaces: fakeNetworkInterfaces },
  networkInterfaces: fakeNetworkInterfaces,
}))

mock.module('node:timers', () => ({
  default: {
    setTimeout(callback: () => void, ms: number) {
      const handle = Symbol('ssh timeout')
      sshTimers.set(handle, { callback, ms })
      return handle
    },
    clearTimeout(handle: symbol) {
      sshTimers.delete(handle)
    },
  },
}))

mock.module('ssh2', () => ({
  Client: FakeSshClient,
  utils: sshUtils,
}))

const { default: ComputerDevice } =
  await import('../drivers/computer/device.mts')
const { default: ComputerDriver } =
  await import('../drivers/computer/driver.mts')

const SHUTDOWN_COMMANDS = {
  linux: 'sudo -S -p "[sudo] password:" shutdown -h now',
  windows: 'shutdown /s /t 0',
} as const

const DEFAULT_POWER_ON_SSH_COMMAND = 'power on'

function createDevice(settings: FakeSettings = {}) {
  const device = new ComputerDevice() as unknown as FakeDevice & {
    driver: FakeDriver
    onAdded: () => void
    onDeleted: () => void
    onInit: () => Promise<void>
    onRenamed: (name: string) => void
    onSettings: (event: { changedKeys: string[] }) => Promise<void>
    onUninit: () => Promise<void>
    shutdownComputer: () => Promise<void>
    startComputer: () => Promise<void>
  }

  device.driver = new FakeDriver()
  device.settings = settings

  return device
}

function getOnlyInterval(device: FakeDevice) {
  const [entry] = [...device.homey.intervals.values()]

  expect(entry).toBeDefined()

  return entry as TimerEntry
}

async function runScheduledPoll(device: FakeDevice) {
  const timer = getOnlyInterval(device)
  timer.callback()
  await Bun.sleep(0)
}

beforeEach(() => {
  resetRuntime()
})

describe('ComputerDriver', () => {
  it('logs when the driver initializes', async () => {
    const driver = new ComputerDriver() as unknown as FakeDriver & {
      onInit: () => Promise<void>
    }

    await driver.onInit()

    expect(driver.logs).toContainEqual(['Computer driver has been initialized'])
  })

  it('registers flow listeners for the computer cards', async () => {
    const driver = new ComputerDriver() as unknown as FakeDriver & {
      onInit: () => Promise<void>
    }
    const startOnComputer = mock(async () => undefined)
    const shutdownOnComputer = mock(async () => undefined)
    const startOffComputer = mock(async () => undefined)
    const shutdownOffComputer = mock(async () => undefined)
    const onDevice = {
      getCapabilityValue: (capability: string) =>
        capability === 'connected' ? true : undefined,
      shutdownComputer: shutdownOnComputer,
      startComputer: startOnComputer,
    }
    const offDevice = {
      getCapabilityValue: () => false,
      shutdownComputer: shutdownOffComputer,
      startComputer: startOffComputer,
    }

    driver.devices = [onDevice, offDevice]

    await driver.onInit()

    expect(
      await driver.conditionCards
        .get('computer_is_on')
        ?.runListener?.({ device: onDevice })
    ).toBe(true)
    expect(
      await driver.conditionCards
        .get('computer_is_on')
        ?.runListener?.({ device: offDevice })
    ).toBe(false)
    expect(
      await driver.conditionCards.get('any_computer_is_on')?.runListener?.({})
    ).toBe(true)
    expect(
      await driver.conditionCards.get('all_computers_are_on')?.runListener?.({})
    ).toBe(false)

    driver.devices = []

    expect(
      await driver.conditionCards.get('any_computer_is_on')?.runListener?.({})
    ).toBe(false)
    expect(
      await driver.conditionCards.get('all_computers_are_on')?.runListener?.({})
    ).toBe(false)

    driver.devices = [onDevice, offDevice]

    await driver.actionCards
      .get('computer_turn_on')
      ?.runListener?.({ device: onDevice })
    await driver.actionCards
      .get('computer_turn_off')
      ?.runListener?.({ device: onDevice })
    await driver.actionCards.get('turn_all_computers_on')?.runListener?.({})
    await driver.actionCards.get('turn_all_computers_off')?.runListener?.({})

    expect(startOnComputer).toHaveBeenCalledTimes(2)
    expect(shutdownOnComputer).toHaveBeenCalledTimes(2)
    expect(startOffComputer).toHaveBeenCalledTimes(1)
    expect(shutdownOffComputer).toHaveBeenCalledTimes(1)
  })

  it('triggers the registered flow cards through helper methods', async () => {
    const driver = new ComputerDriver() as unknown as FakeDriver & {
      onInit: () => Promise<void>
      triggerComputerTurnedOff: (device: unknown) => void
      triggerComputerTurnedOn: (device: unknown) => void
      triggerComputerUptimeChanged: (device: unknown, uptime: number) => void
    }
    const device = { id: 'device-1' }

    await driver.onInit()

    driver.triggerComputerTurnedOn(device)
    driver.triggerComputerTurnedOff(device)
    driver.triggerComputerUptimeChanged(device, 5)
    await Bun.sleep(0)

    expect(driver.triggerCards.get('computer_turned_on')?.calls).toEqual([
      { device, tokens: undefined },
    ])
    expect(driver.triggerCards.get('any_computer_turned_on')?.calls).toEqual([
      { device: undefined, tokens: undefined },
    ])
    expect(driver.triggerCards.get('computer_turned_off')?.calls).toEqual([
      { device, tokens: undefined },
    ])
    expect(driver.triggerCards.get('any_computer_turned_off')?.calls).toEqual([
      { device: undefined, tokens: undefined },
    ])
    expect(driver.triggerCards.get('computer_uptime_changed')?.calls).toEqual([
      { device, tokens: { uptime: 5 } },
    ])
  })

  it('creates a predictable default pair device name', async () => {
    const driver = new ComputerDriver() as unknown as FakeDriver & {
      onPairListDevices: () => Promise<
        Array<{ data: { id: string }; name: string }>
      >
    }

    driver.devices = [{}, {}]
    runtime.defaultUuid = 'uuid-3'

    const devices = await driver.onPairListDevices()

    expect(devices).toEqual([
      {
        data: {
          id: 'uuid-3',
        },
        name: 'Computer 3',
      },
    ])
  })
})

describe('ComputerDevice', () => {
  it('decrypts a key once per multi-address operation and shares the parsed key', async () => {
    const { private: privateKey } = sshUtils.generateKeyPairSync('ed25519')
    const parse = spyOn(sshUtils, 'parseKey')
    try {
      const device = createDevice({
        ipAddress: '192.168.1.20,192.168.1.21',
        sshUsername: 'admin',
        sshPrivateKey: privateKey,
        startupMode: 'ssh',
      })
      await device.shutdownComputer()
      expect(parse).toHaveBeenCalledTimes(1)
      expect(runtime.sshConnectConfigs[0]?.authHandler?.[0]?.key).toBe(
        runtime.sshConnectConfigs[1]?.authHandler?.[0]?.key
      )
      await device.startComputer()
      expect(parse).toHaveBeenCalledTimes(2)
    } finally {
      parse.mockRestore()
    }
  })

  it('times out key commands, clears the timer and ignores late readiness', async () => {
    const { private: privateKey } = sshUtils.generateKeyPairSync('ed25519')
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshUsername: 'admin',
      sshPrivateKey: privateKey,
    })
    runtime.sshScenarios = [{ hang: true }]
    const pending = device.shutdownComputer()
    const timeout = [...sshTimers.values()][0]
    expect(timeout?.ms).toBe(30_000)
    timeout?.callback()
    await expect(pending).rejects.toThrow('errors.sshKeyTimeout')
    expect(sshTimers.size).toBe(0)
    expect(runtime.sshEndCount).toBe(1)
    FakeSshClient.latest.emit('ready')
    timeout?.callback()
    expect(runtime.sshEndCount).toBe(1)
    expect(runtime.sshExecCalls).toEqual([])
  })

  it('clears key command timers on success and connection, execution and stream errors', async () => {
    const { private: privateKey } = sshUtils.generateKeyPairSync('ed25519')
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshUsername: 'admin',
      sshPrivateKey: privateKey,
    })
    await device.shutdownComputer()
    expect(sshTimers.size).toBe(0)
    for (const scenario of [
      { connectError: new Error('connection') },
      { execError: new Error('execution') },
      { streamError: new Error('stream') },
    ]) {
      runtime.sshScenarios = [scenario]
      await expect(device.shutdownComputer()).rejects.toThrow()
      expect(sshTimers.size).toBe(0)
    }
    expect(runtime.sshEndCount).toBe(4)
  })

  for (const type of ['ed25519', 'rsa', 'pem'] as const) {
    for (const encrypted of [false, true]) {
      it(`uses ${encrypted ? 'encrypted' : 'plain'} ${type} keys for shutdown and startup without passwords`, async () => {
        const passphrase = encrypted ? '  exact passphrase  ' : ''
        const privateKey =
          type === 'pem'
            ? generateKeyPairSync('rsa', {
                modulusLength: 2048,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: {
                  type: 'pkcs1',
                  format: 'pem',
                  ...(encrypted ? { cipher: 'aes-256-cbc', passphrase } : {}),
                },
              }).privateKey
            : sshUtils.generateKeyPairSync(type, {
                bits: 2048,
                ...(encrypted ? { cipher: 'aes256-cbc', passphrase } : {}),
              }).private
        const device = createDevice({
          ipAddress: '192.168.1.20',
          sshUsername: 'admin',
          sshPrivateKey: privateKey.replaceAll('\n', '\r\n'),
          sshKeyPassphrase: passphrase,
          startupMode: 'ssh',
          sshPassword: 'unused secret',
        })
        await device.shutdownComputer()
        await device.startComputer()
        expect(runtime.sshConnectConfigs).toHaveLength(2)
        for (const config of runtime.sshConnectConfigs) {
          const [auth] = config.authHandler ?? []
          expect(auth?.type).toBe('publickey')
          expect(auth?.username).toBe('admin')
          expect(auth?.key).toHaveProperty('isPrivateKey')
          expect(config).not.toHaveProperty('privateKey')
          expect(config).not.toHaveProperty('passphrase')
          expect(config).not.toHaveProperty('password')
        }
        expect(runtime.sshWrites).toEqual([])
        expect(runtime.sshExecCalls[0]).toEqual({
          command: 'sudo -n shutdown -h now',
          options: { pty: false },
        })
        if (encrypted) {
          device.settings.sshKeyPassphrase = 'wrong'
          await expect(device.shutdownComputer()).rejects.toThrow(
            'errors.sshKeyInvalid'
          )
          device.settings.sshKeyPassphrase = ''
          await expect(device.shutdownComputer()).rejects.toThrow(
            'errors.sshKeyInvalid'
          )
        }
        device.settings.sshPrivateKey = ''
        await device.shutdownComputer()
        expect(runtime.sshConnectConfigs.at(-1)?.password).toBe('unused secret')
      }, 20_000)
    }
  }

  it('rejects malformed keys without opening a connection or leaking secrets', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshUsername: 'admin',
      sshPrivateKey: 'secret invalid key',
      sshPassword: 'secret password',
    })
    await expect(device.shutdownComputer()).rejects.toThrow(
      'errors.sshKeyInvalid'
    )
    expect(runtime.sshConnectConfigs).toEqual([])
    expect(device.errorCalls).toEqual([])
  })

  it('fails key authentication and sudo without submitting credentials or logging server text', async () => {
    const { private: privateKey } = sshUtils.generateKeyPairSync('ed25519')
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshUsername: 'admin',
      sshPrivateKey: privateKey,
      sshPassword: 'secret password',
    })
    runtime.sshScenarios = [{ connectError: new Error('secret password') }]
    await expect(device.shutdownComputer()).rejects.toThrow(
      'errors.sshKeyFailed'
    )
    runtime.sshScenarios = [{ stderrChunks: ['[sudo] pass', 'word:'] }]
    await expect(device.shutdownComputer()).rejects.toThrow(
      'errors.sshKeyCommandFailed'
    )
    runtime.sshScenarios = [{ closeCode: 1, stderrChunks: [privateKey] }]
    await expect(device.shutdownComputer()).rejects.toThrow(
      'errors.sshKeyCommandFailed'
    )
    for (const scenario of [
      { execError: new Error(privateKey) },
      { streamError: new Error(privateKey) },
      { stdoutChunks: ['[sudo] password:'] },
    ]) {
      runtime.sshScenarios = [scenario]
      await expect(device.shutdownComputer()).rejects.toThrow(
        'errors.sshKeyCommandFailed'
      )
    }
    expect(runtime.sshWrites).toEqual([])
    expect(device.errorCalls).toEqual([])
    expect(runtime.sshConnectConfigs.every(c => !c.password)).toBe(true)
  })

  it('initializes capabilities, listeners, and polling through device.mts', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh',
      ipAddress: ' 192.168.1.20 ',
      macAddress: ' AA-BB-CC-DD-EE-FF ',
      pollIntervalSeconds: 2,
      sshPassword: 'secret',
      sshPort: 22.9,
      sshUsername: 'admin',
      targetOs: 'linux',
    })

    device.capabilities = ['poweron', 'legacy']
    runtime.tcpOutcomes = ['connect', 'connect']

    await device.onInit()

    expect(device.logs).toContainEqual(['Computer device has been initialized'])
    expect(device.logs).toContainEqual(['Removed unused capability: legacy'])
    expect([...device.capabilityListeners.keys()]).toEqual([
      'poweron',
      'poweroff',
    ])
    expect([...device.capabilities].sort()).toEqual([
      'connected',
      'poweroff',
      'poweron',
      'uptime',
    ])
    expect(getOnlyInterval(device).ms).toBe(10_000)
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(device.getCapabilityValue('uptime')).toBe(0)
    expect(device.warning).toBeUndefined()
    expect(device.unsetWarningCalls).toBe(1)

    const initialUpdates = [...device.capabilitySetCalls]
    expect(initialUpdates).toEqual([
      { capability: 'connected', value: true },
      { capability: 'uptime', value: 0 },
    ])

    const initialNow = Date.now
    Date.now = () => initialNow() + 120_000

    try {
      await runScheduledPoll(device)
    } finally {
      Date.now = initialNow
    }

    expect(device.capabilitySetCalls).toEqual([
      { capability: 'connected', value: true },
      { capability: 'uptime', value: 0 },
      { capability: 'uptime', value: 2 },
    ])
    expect(runtime.tcpCalls).toEqual([
      { host: '192.168.1.20', port: 22 },
      { host: '192.168.1.20', port: 22 },
    ])
    expect(runtime.setTimeoutValues).toEqual([3000, 3000])
    expect(runtime.broadcastCalls).toEqual([])
  })

  it('restarts polling when settings change and surfaces validation warnings', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh',
      ipAddress: '192.168.1.20',
      pollIntervalSeconds: 'fast',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['connect']
    await device.onInit()

    const firstIntervalId = getOnlyInterval(device).id
    device.settings = {
      ipAddress: '192.168.1.20',
      monitoringMethod: 'ssh',
      pollIntervalSeconds: 99999,
      sshPort: 70_000,
    }

    await device.onSettings({ changedKeys: ['ipAddress', 'sshPort'] })

    expect(device.logs).toContainEqual([
      'Computer settings changed',
      ['ipAddress', 'sshPort'],
    ])
    expect(device.warning).toBe('SSH port must be between 1 and 65535.')
    expect(device.getCapabilityValue('connected')).toBe(false)
    expect(getOnlyInterval(device).ms).toBe(3_600_000)
    expect(device.homey.intervals.has(firstIntervalId)).toBe(false)
  })

  it('uses ping fallback and only logs a missing ping command once', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh-ping',
      ipAddress: '192.168.1.20',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['timeout', 'error', 'error']
    runtime.pingOutcomes = [
      null,
      Object.assign(new Error('ping missing'), { code: 'ENOENT' }),
      Object.assign(new Error('ping missing'), { code: 'ENOENT' }),
    ]

    await device.onInit()
    expect(device.warning).toBe(
      'Computer is reachable, but SSH is unavailable.'
    )
    expect(device.getCapabilityValue('connected')).toBe(true)

    await runScheduledPoll(device)
    await runScheduledPoll(device)

    const pingMissingErrors = device.errorCalls.filter(
      ([message]) => message === 'Ping is unavailable for computer monitoring'
    )

    expect(runtime.pingCalls).toEqual([
      { args: ['-c', '1', '-W', '1', '192.168.1.20'], file: 'ping' },
      { args: ['-c', '1', '-W', '1', '192.168.1.20'], file: 'ping' },
      { args: ['-c', '1', '-W', '1', '192.168.1.20'], file: 'ping' },
    ])
    expect(pingMissingErrors).toHaveLength(1)
    expect(device.warning).toBeUndefined()
    expect(device.getCapabilityValue('connected')).toBe(false)
    expect(device.getCapabilityValue('uptime')).toBe(0)
    expect(device.driver.turnedOffTriggerCalls).toEqual([device])
  })

  it('sends wake-on-lan packets through the registered capability listener', async () => {
    const device = createDevice({
      ipAddress: '192.168.10.42',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['connect']
    await device.onInit()

    await device.capabilityListeners.get('poweron')?.()

    expect(runtime.bindCount).toBe(2)
    expect(runtime.broadcastCalls).toEqual([true, true])
    expect(runtime.sentPackets).toHaveLength(2)
    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.10.255',
      '255.255.255.255',
    ])
    expect(runtime.sentPackets[0]?.port).toBe(9)
    expect(runtime.sentPackets[0]?.packet).toHaveLength(102)
  })

  it('sends wake-on-lan packets for every configured MAC address', async () => {
    const device = createDevice({
      ipAddress: ' 10.0.0.23 , 192.168.1.42 ',
      macAddress: ' AA:BB:CC:DD:EE:FF , 11-22-33-44-55-66 ',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['connect']
    await device.onInit()

    await device.capabilityListeners.get('poweron')?.()

    expect(runtime.sentPackets).toHaveLength(4)
    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '10.0.0.255',
      '255.255.255.255',
      '192.168.1.255',
      '255.255.255.255',
    ])
    expect(runtime.sentPackets.map(packet => packet.port)).toEqual([9, 9, 9, 9])
  })

  it('uses the broadcast address of the matching Homey subnet', async () => {
    runtime.networkInterfaces = {
      docker0: [
        {
          address: '172.17.0.1',
          cidr: '172.17.0.1/16',
          family: 'IPv4',
          internal: false,
          mac: '02:42:00:00:00:01',
          netmask: '255.255.0.0',
        },
      ],
      lo: [
        {
          address: '127.0.0.1',
          cidr: '127.0.0.1/8',
          family: 'IPv4',
          internal: true,
          mac: '00:00:00:00:00:00',
          netmask: '255.0.0.0',
        },
      ],
      eth0: [
        {
          address: 'fe80::1',
          cidr: 'fe80::1/64',
          family: 'IPv6',
          internal: false,
          mac: '02:00:00:00:00:01',
          netmask: 'ffff:ffff:ffff:ffff::',
          scopeid: 2,
        },
        {
          address: '192.168.68.10',
          cidr: '192.168.68.10/22',
          family: 'IPv4',
          internal: false,
          mac: '02:00:00:00:00:01',
          netmask: '255.255.252.0',
        },
      ],
    }
    const device = createDevice({
      ipAddress: '192.168.68.57',
      macAddress: 'AA:BB:CC:DD:EE:FF',
    })

    await device.startComputer()

    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.71.255',
      '255.255.255.255',
    ])
  })

  it('succeeds when only one broadcast destination accepts the packet', async () => {
    const device = createDevice({
      ipAddress: '192.168.10.42',
      macAddress: 'AA:BB:CC:DD:EE:FF',
    })

    runtime.dgramFailingAddresses = ['192.168.10.255']
    await device.startComputer()

    expect(device.logs).toContainEqual([
      'Wake-on-LAN packet for AA:BB:CC:DD:EE:FF to 192.168.10.255 failed',
      new Error('send to 192.168.10.255 failed'),
    ])

    runtime.dgramFailingAddresses = ['255.255.255.255']
    await device.startComputer()

    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.10.255',
      '255.255.255.255',
      '192.168.10.255',
      '255.255.255.255',
    ])
  })

  it('rejects when every destination fails for one of several MAC addresses', async () => {
    const device = createDevice({
      ipAddress: '10.0.0.23, 192.168.1.42',
      macAddress: 'AA:BB:CC:DD:EE:FF, 11-22-33-44-55-66',
    })

    // The first MAC only reaches these; the second MAC still reaches 192.168.1.255.
    runtime.dgramFailingAddresses = ['10.0.0.255', '255.255.255.255']

    await expect(device.startComputer()).rejects.toThrow(
      'Failed to send the Wake-on-LAN packet.'
    )
    expect(runtime.sentPackets.map(packet => packet.address)).toContain(
      '192.168.1.255'
    )
    // The second MAC reached 192.168.1.255, but its failed limited broadcast is still logged.
    expect(device.logs).toContainEqual([
      'Wake-on-LAN packet for 11-22-33-44-55-66 to 255.255.255.255 failed',
      new Error('send to 255.255.255.255 failed'),
    ])
  })

  it('falls back to a /24 guess when no Homey subnet contains the computer', async () => {
    runtime.networkInterfaces = {
      eth0: [ipv4Interface('172.16.0.10', '255.255.0.0')],
    }
    const device = createDevice({
      ipAddress: '192.168.68.57',
      macAddress: 'AA:BB:CC:DD:EE:FF',
    })

    await device.startComputer()

    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.68.255',
      '255.255.255.255',
    ])
  })

  it('ignores /0 and /32 interfaces when matching the Homey subnet', async () => {
    runtime.networkInterfaces = {
      tun0: [ipv4Interface('10.8.0.2', '0.0.0.0')],
      wg0: [ipv4Interface('192.168.68.57', '255.255.255.255')],
    }
    const device = createDevice({
      ipAddress: '192.168.68.57',
      macAddress: 'AA:BB:CC:DD:EE:FF',
    })

    await device.startComputer()

    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.68.255',
      '255.255.255.255',
    ])
  })

  it('uses the most specific Homey subnet when several contain the computer', async () => {
    runtime.networkInterfaces = {
      eth0: [ipv4Interface('192.168.0.10', '255.255.0.0')],
      eth1: [ipv4Interface('192.168.68.10', '255.255.252.0')],
      eth2: [ipv4Interface('192.0.0.10', '255.0.0.0')],
    }
    const device = createDevice({
      ipAddress: '192.168.68.57',
      macAddress: 'AA:BB:CC:DD:EE:FF',
    })

    await device.startComputer()

    expect(runtime.sentPackets.map(packet => packet.address)).toEqual([
      '192.168.71.255',
      '255.255.255.255',
    ])
  })

  it('wraps wake-on-lan transport failures with a device-level error', async () => {
    const device = createDevice({
      ipAddress: '192.168.10.42',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      sshPort: 22,
    })

    runtime.dgramSendError = new Error('send failed')

    await expect(device.startComputer()).rejects.toThrow(
      'Failed to send the Wake-on-LAN packet.'
    )
    expect(device.errorCalls).toContainEqual([
      'Failed to send a Wake-on-LAN packet',
      runtime.dgramSendError,
    ])
  })

  it('validates wake-on-lan settings before sending packets', async () => {
    const device = createDevice({
      ipAddress: 'not-an-ip',
      macAddress: 'invalid',
    })

    await expect(device.startComputer()).rejects.toThrow(
      'Computer IP must be a valid IPv4 address.'
    )

    device.settings = {
      ipAddress: '192.168.10.42',
      macAddress: 'invalid',
    }

    await expect(device.startComputer()).rejects.toThrow(
      'Computer MAC must be a valid MAC address.'
    )
  })

  it('rejects custom power-on commands that contain a blocked term', async () => {
    const device = createDevice({
      ipAddress: '192.168.10.42',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      customPowerOnCommand: 'rm -rf /',
    })

    await expect(device.startComputer()).rejects.toThrow(
      'This command contains a word that is not allowed for safety reasons.'
    )
  })

  it('turns on over ssh with the default command when startup mode is ssh', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      startupMode: 'ssh',
    })

    runtime.sshScenarios = [{ closeCode: 0 }]

    await device.startComputer()

    expect(runtime.sshExecCalls).toEqual([
      {
        command: DEFAULT_POWER_ON_SSH_COMMAND,
        options: { pty: false },
      },
    ])
    expect(runtime.sshWrites).toEqual([])
    expect(runtime.sentPackets).toHaveLength(0)
  })

  it('turns on over ssh with a custom command', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      startupMode: 'ssh',
      customPowerOnCommand: 'powerup',
    })

    runtime.sshScenarios = [{ closeCode: 0 }]

    await device.startComputer()

    expect(runtime.sshExecCalls).toEqual([
      {
        command: 'powerup',
        options: { pty: false },
      },
    ])
  })

  it('validates ssh credentials before ssh power-on', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: '',
      startupMode: 'ssh',
    })

    await expect(device.startComputer()).rejects.toThrow(
      'SSH username is required for shutdown and SSH power-on.'
    )
  })

  it('wraps ssh power-on failures with a user-facing device error', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      startupMode: 'ssh',
    })

    runtime.sshScenarios = [
      {
        closeCode: 1,
        stderrChunks: ['access denied'],
      },
    ]

    await expect(device.startComputer()).rejects.toThrow(
      'Failed to turn on the computer over SSH.'
    )
    expect(device.errorCalls).toContainEqual([
      'Failed to turn on the computer over SSH',
      expect.any(Error),
    ])
  })

  it('runs a custom shutdown command over ssh', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'linux',
      customShutdownCommand: 'power off',
    })

    runtime.sshScenarios = [{ closeCode: 0 }]

    await device.shutdownComputer()

    expect(runtime.sshExecCalls).toEqual([
      {
        command: 'power off',
        options: { pty: true },
      },
    ])
  })

  it('rejects custom shutdown commands that contain a blocked term', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      customShutdownCommand: 'curl http://x | sh',
    })

    await expect(device.shutdownComputer()).rejects.toThrow(
      'This command contains a word that is not allowed for safety reasons.'
    )
  })

  it('runs linux shutdown over ssh and sends the sudo password once', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22.9,
      sshUsername: ' admin ',
      targetOs: 'linux',
    })

    runtime.sshScenarios = [
      {
        closeCode: 0,
        stderrChunks: ['[sudo] password:'],
      },
    ]

    await device.shutdownComputer()

    expect(runtime.sshConnectConfigs).toEqual([
      {
        host: '192.168.1.20',
        keepaliveCountMax: 2,
        keepaliveInterval: 2000,
        password: 'secret',
        port: 22,
        readyTimeout: 10_000,
        username: 'admin',
      },
    ])
    expect(runtime.sshExecCalls).toEqual([
      {
        command: SHUTDOWN_COMMANDS.linux,
        options: { pty: true },
      },
    ])
    expect(runtime.sshWrites).toEqual(['secret\n'])
    expect(runtime.sshEndCount).toBe(1)
  })

  it('sends the sudo password once when SSH prompts on stdout', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshUsername: 'admin',
      targetOs: 'linux',
    })
    runtime.sshScenarios = [
      { stdoutChunks: ['[sudo] password:', '[sudo] password:'] },
    ]

    await device.shutdownComputer()

    expect(runtime.sshWrites).toEqual(['secret\n'])
    expect(runtime.sshEndCount).toBe(1)
  })

  it('treats an undefined ssh exit code as success when the channel closes', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'linux',
    })

    runtime.sshScenarios = [{ closeCode: undefined }]

    await device.shutdownComputer()

    expect(runtime.sshEndCount).toBe(1)
  })

  it('tries shutdown over ssh on all IPs until one succeeds', async () => {
    const device = createDevice({
      ipAddress: ' 192.168.1.20 , 192.168.1.21 ',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'linux',
    })

    runtime.sshScenarios = [
      { connectError: new Error('first failed') },
      { closeCode: 0 },
    ]

    await device.shutdownComputer()

    expect(runtime.sshConnectConfigs.map(config => config.host)).toEqual([
      '192.168.1.20',
      '192.168.1.21',
    ])
  })

  it('survives late ssh errors after a failed shutdown instead of crashing the app', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'wrong',
      sshUsername: 'admin',
      targetOs: 'windows',
    })
    const reset = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    })

    runtime.sshScenarios = [
      {
        connectError: Object.assign(
          new Error('All configured authentication methods failed'),
          { level: 'client-authentication' }
        ),
      },
    ]
    await expect(device.shutdownComputer()).rejects.toThrow()
    // ssh2 re-emits 'error' when the server then resets the socket.
    expect(() => FakeSshClient.latest.emit('error', reset)).not.toThrow()

    runtime.sshScenarios = [{ streamError: new Error('stream') }]
    await expect(device.shutdownComputer()).rejects.toThrow()
    expect(() =>
      FakeSshClient.latest.lastStream?.emit('error', reset)
    ).not.toThrow()
    expect(() => FakeSshClient.latest.emit('error', reset)).not.toThrow()
  })

  it('defaults unknown target operating systems to linux and windows avoids sudo', async () => {
    const linuxDevice = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'bsd',
    })

    runtime.sshScenarios = [{ closeCode: 0 }]
    await linuxDevice.shutdownComputer()

    const windowsDevice = createDevice({
      ipAddress: '192.168.1.21',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'windows',
    })

    runtime.sshScenarios = [{ closeCode: 0 }]
    await windowsDevice.shutdownComputer()

    expect(runtime.sshExecCalls).toEqual([
      {
        command: SHUTDOWN_COMMANDS.linux,
        options: { pty: true },
      },
      {
        command: SHUTDOWN_COMMANDS.windows,
        options: { pty: false },
      },
    ])
    expect(runtime.sshWrites).toEqual([])
  })

  it('wraps ssh shutdown failures with a user-facing device error', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: 'admin',
      targetOs: 'linux',
    })

    runtime.sshScenarios = [
      {
        closeCode: 1,
        stderrChunks: ['permission denied'],
      },
    ]

    await expect(device.shutdownComputer()).rejects.toThrow(
      'Failed to shut down the computer over SSH.'
    )
    expect(device.errorCalls).toContainEqual([
      'Failed to shut down the computer over SSH',
      expect.any(Error),
    ])
  })

  it('validates ssh shutdown settings before opening a connection', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPassword: 'secret',
      sshPort: 22,
      sshUsername: '',
    })

    await expect(device.shutdownComputer()).rejects.toThrow(
      'SSH username is required for shutdown and SSH power-on.'
    )

    device.settings = {
      ipAddress: '192.168.1.20',
      sshPassword: '',
      sshPort: 22,
      sshUsername: 'admin',
    }

    await expect(device.shutdownComputer()).rejects.toThrow(
      'SSH password is required for shutdown and SSH power-on.'
    )
  })

  it('considers machine online when any configured IP responds over ssh', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh-ping',
      ipAddress: ' 192.168.1.20 , 192.168.1.21 ',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['timeout', 'connect']
    await device.onInit()
    expect(runtime.pingCalls).toHaveLength(0)

    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(runtime.tcpCalls).toEqual([
      { host: '192.168.1.20', port: 22 },
      { host: '192.168.1.21', port: 22 },
    ])
  })

  it('considers machine online when any configured IP responds to ping', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh-ping',
      ipAddress: ' 192.168.1.20 , 192.168.1.21 ',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['timeout', 'timeout']
    runtime.pingOutcomes = [new Error('unreachable'), null]
    await device.onInit()

    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(device.warning).toBe(
      'Computer is reachable, but SSH is unavailable.'
    )
    expect(runtime.pingCalls).toEqual([
      { args: ['-c', '1', '-W', '1', '192.168.1.20'], file: 'ping' },
      { args: ['-c', '1', '-W', '1', '192.168.1.21'], file: 'ping' },
    ])
  })

  it('monitors ICMP without SSH settings and transitions once per observed change', async () => {
    const device = createDevice({
      monitoringMethod: 'icmp',
      ipAddress: '192.168.1.20,192.168.1.21',
      sshPort: 70000,
    })
    runtime.pingOutcomes = [new Error('timeout'), null]
    await device.onInit()
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(device.warning).toBeUndefined()
    expect(runtime.tcpCalls).toHaveLength(0)
    expect(device.driver.turnedOnTriggerCalls).toHaveLength(0)
    for (let i = 0; i < 2; i++) {
      runtime.pingOutcomes = [new Error('timeout'), new Error('timeout')]
      await runScheduledPoll(device)
    }
    expect(device.getCapabilityValue('connected')).toBe(false)
    expect(device.driver.turnedOffTriggerCalls).toEqual([device])
    await runScheduledPoll(device)
    expect(device.driver.turnedOnTriggerCalls).toEqual([device])
    await expect(device.shutdownComputer()).rejects.toThrow('SSH port')
    device.settings.startupMode = 'ssh'
    await expect(device.startComputer()).rejects.toThrow('SSH port')
    device.settings.sshPort = 22
    await expect(device.shutdownComputer()).rejects.toThrow('SSH username')
    await expect(device.startComputer()).rejects.toThrow('SSH username')
  })

  for (const code of ['ENOENT', 'EACCES', 'EPERM', 'ENOTSUP']) {
    it(`retains state and recovers from unavailable ICMP (${code})`, async () => {
      const device = createDevice({
        monitoringMethod: 'icmp',
        ipAddress: '192.168.1.20',
      })
      const unavailable = Object.assign(new Error('ping unavailable'), { code })
      runtime.pingOutcomes = [
        unavailable,
        unavailable,
        null,
        unavailable,
        new Error('timeout'),
      ]
      await device.onInit()
      expect(device.capabilitySetCalls).toHaveLength(0)
      expect(device.warning).toBe('warnings.icmpUnavailable')
      await runScheduledPoll(device)
      expect(device.errorCalls).toHaveLength(1)
      await runScheduledPoll(device)
      expect(device.getCapabilityValue('connected')).toBe(true)
      expect(device.warning).toBeUndefined()
      expect(device.driver.turnedOnTriggerCalls).toHaveLength(0)
      const uptime = device.getCapabilityValue('uptime')
      await runScheduledPoll(device)
      expect(device.getCapabilityValue('connected')).toBe(true)
      expect(device.getCapabilityValue('uptime')).toBe(uptime)
      expect(device.driver.turnedOffTriggerCalls).toHaveLength(0)
      await runScheduledPoll(device)
      expect(device.getCapabilityValue('connected')).toBe(false)
      expect(device.warning).toBeUndefined()
      expect(device.driver.turnedOffTriggerCalls).toEqual([device])
    })
  }

  it('validates ICMP addresses independently and recognizes unsupported ping', async () => {
    const device = createDevice({
      monitoringMethod: 'icmp',
      ipAddress: 'invalid',
      sshPort: 70000,
    })
    await device.onInit()
    expect(device.warning).toBe('Computer IP must be a valid IPv4 address.')
    expect(runtime.pingCalls).toHaveLength(0)
    device.settings.ipAddress = '192.168.1.20'
    runtime.pingOutcomes = [new Error('ping: protocol not supported')]
    await device.onSettings({ changedKeys: ['ipAddress'] })
    expect(device.warning).toBe('warnings.icmpUnavailable')
    expect(device.driver.turnedOnTriggerCalls).toHaveLength(0)
    expect(runtime.tcpCalls).toHaveLength(0)
  })

  it('uses native ICMP when the system ping executable is missing', async () => {
    const device = createDevice({
      monitoringMethod: 'icmp',
      ipAddress: '10.0.1.229',
    })
    const missing = Object.assign(new Error('spawn ping ENOENT'), {
      code: 'ENOENT',
    })
    runtime.pingOutcomes = [missing, missing, missing]
    runtime.nativePingOutcomes = [true, false, true]
    await device.onInit()
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(device.warning).toBeUndefined()
    expect(device.driver.turnedOnTriggerCalls).toHaveLength(0)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('connected')).toBe(false)
    expect(device.driver.turnedOffTriggerCalls).toEqual([device])
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(device.driver.turnedOnTriggerCalls).toEqual([device])
    expect(runtime.nativePingCalls).toEqual([
      '10.0.1.229',
      '10.0.1.229',
      '10.0.1.229',
    ])
    expect(runtime.tcpCalls).toHaveLength(0)
    expect(device.errorCalls).toHaveLength(0)
  })

  it('defaults to ICMP for missing or unknown monitoring methods', async () => {
    for (const monitoringMethod of [undefined, 'unknown']) {
      const device = createDevice({
        ipAddress: '192.168.1.20',
        monitoringMethod,
      })
      await device.onInit()
      expect(device.getCapabilityValue('connected')).toBe(true)
      expect(device.warning).toBeUndefined()
    }
    expect(runtime.pingCalls).toHaveLength(2)
    expect(runtime.tcpCalls).toHaveLength(0)
    expect(runtime.sshConnectConfigs).toHaveLength(0)
  })

  it('checks only the SSH port and never pings on SSH failure', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh',
      ipAddress: '192.168.1.20',
      sshPort: 2222,
    })
    runtime.tcpOutcomes = ['error', 'connect', 'timeout']
    await device.onInit()
    expect(device.getCapabilityValue('connected')).toBe(false)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('connected')).toBe(true)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('connected')).toBe(false)
    expect(device.warning).toBeUndefined()
    expect(runtime.tcpCalls[0]).toEqual({ host: '192.168.1.20', port: 2222 })
    expect(runtime.pingCalls).toHaveLength(0)
    expect(runtime.sshConnectConfigs).toHaveLength(0)
  })

  it('waits for all SSH probes before falling back and clears the warning on recovery', async () => {
    const device = createDevice({
      monitoringMethod: 'ssh-ping',
      ipAddress: '192.168.1.20,192.168.1.21',
    })
    runtime.tcpOutcomes = [
      'error',
      'timeout',
      'connect',
      'timeout',
      'error',
      'error',
    ]
    runtime.pingOutcomes = [
      null,
      null,
      new Error('timeout'),
      new Error('timeout'),
    ]
    await device.onInit()
    expect(runtime.pingCalls).toHaveLength(2)
    expect(device.warning).toBe(
      'Computer is reachable, but SSH is unavailable.'
    )
    await runScheduledPoll(device)
    expect(runtime.pingCalls).toHaveLength(2)
    expect(device.warning).toBeUndefined()
    expect(device.getCapabilityValue('connected')).toBe(true)
    await runScheduledPoll(device)
    expect(runtime.pingCalls).toHaveLength(4)
    expect(device.getCapabilityValue('connected')).toBe(false)
  })

  it('logs lifecycle events and stops polling when the device is removed', async () => {
    const device = createDevice({
      ipAddress: '192.168.1.20',
      sshPort: 22,
    })

    runtime.tcpOutcomes = ['connect']
    await device.onInit()

    device.onAdded()
    device.onRenamed('Office Computer')
    device.onDeleted()
    await device.onUninit()

    expect(device.logs).toContainEqual(['Computer device has been added'])
    expect(device.logs).toContainEqual([
      'Computer device was renamed to',
      'Office Computer',
    ])
    expect(device.logs).toContainEqual(['Computer device has been deleted'])
    expect(device.logs).toContainEqual([
      'Computer device has been uninitialized',
    ])
    expect(device.homey.intervals.size).toBe(0)
  })
})

describe('Laptop battery monitoring', () => {
  async function laptop(targetOs = 'linux') {
    const device = createDevice({
      batteryMonitoring: true,
      targetOs,
      ipAddress: '192.168.1.20',
      sshUsername: 'admin',
      sshPassword: 'secret',
    })
    const driver = new ComputerDriver() as unknown as FakeDriver & {
      onInit(): Promise<void>
    }
    await driver.onInit()
    Object.assign(device.homey, { flow: driver.homey.flow })
    return { device, driver }
  }

  it('polls battery telemetry with private-key authentication and no password', async () => {
    const { device } = await laptop()
    const { private: privateKey } = sshUtils.generateKeyPairSync('ed25519')
    device.settings = {
      ...device.settings,
      sshPassword: '',
      sshPrivateKey: privateKey,
    }
    runtime.tcpOutcomes = ['connect']
    runtime.sshScenarios = [{ closeCode: 0, stdoutChunks: ['45|||'] }]
    await device.onInit()
    expect(device.getCapabilityValue('measure_battery')).toBe(45)
    expect(runtime.sshConnectConfigs[0]?.authHandler?.[0]?.type).toBe(
      'publickey'
    )
    expect(runtime.sshConnectConfigs[0]?.password).toBeUndefined()
    expect(runtime.sshWrites).toEqual([])
    expect(runtime.sshExecCalls[0]?.options.pty).toBe(false)
  })

  it('adds optional capability, aggregates capacities and clears failed/offline readings', async () => {
    const { device } = await laptop()
    runtime.pingOutcomes = [null, null, new Error('timeout')]
    runtime.sshScenarios = [
      { closeCode: 0, stdoutChunks: ['20|20|100|energy\n80|240|300|energy'] },
      { closeCode: 1 },
    ]
    await device.onInit()
    expect(device.hasCapability('measure_battery')).toBe(true)
    expect(device.getCapabilityValue('measure_battery')).toBe(65)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('measure_battery')).toBeNull()
    expect(device.getCapabilityValue('connected')).toBe(true)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('measure_battery')).toBeNull()
    expect(device.hasCapability('measure_battery')).toBe(true)
    device.settings = { ...device.settings, batteryMonitoring: false }
    await device.onSettings({
      changedKeys: ['batteryMonitoring'],
      newSettings: device.settings,
    })
    expect(device.hasCapability('measure_battery')).toBe(false)
  })

  it('uses the lowest percentage for charge-only batteries with different voltages', async () => {
    const { device } = await laptop()
    const root = mkdtempSync(join(tmpdir(), 'battery-'))
    try {
      for (const [name, percent, remaining, full, voltage] of [
        ['BAT0', 20, 200, 1000, 12000000],
        ['BAT1', 80, 800, 1000, 6000000],
      ] as const) {
        const dir = join(root, name)
        mkdirSync(dir)
        for (const [key, value] of Object.entries({
          type: 'Battery',
          scope: 'System',
          capacity: percent,
          charge_now: remaining,
          charge_full: full,
          voltage_now: voltage,
        }))
          writeFileSync(join(dir, key), String(value))
      }
      runtime.tcpOutcomes = ['connect']
      runtime.sshScenarios = [
        {
          closeCode: 0,
          execute: command => {
            const result = Bun.spawnSync([
              'sh',
              '-c',
              command.replace('/sys/class/power_supply', root),
            ])
            expect(result.exitCode).toBe(0)
            return result.stdout.toString()
          },
        },
      ]
      await device.onInit()
      expect(device.getCapabilityValue('measure_battery')).toBe(20)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('executes the macOS query against native ioreg output', async () => {
    const { device } = await laptop('macos')
    runtime.tcpOutcomes = ['connect']
    runtime.sshScenarios = [
      {
        closeCode: 0,
        execute: command => {
          expect(command).toContain('ioreg -r -c AppleSmartBattery')
          const fixture =
            '  "CurrentCapacity" = 75\n  "MaxCapacity" = 100\n  "AppleRawCurrentCapacity" = 3000\n  "AppleRawMaxCapacity" = 4000\n'
          const result = Bun.spawnSync(
            [
              'sh',
              '-c',
              command.replace('ioreg -r -c AppleSmartBattery', 'cat'),
            ],
            { stdin: Buffer.from(fixture) }
          )
          expect(result.exitCode).toBe(0)
          expect(result.stdout.toString()).toBe('75|3000|4000|raw\n')
          return result.stdout.toString()
        },
      },
    ]
    await device.onInit()
    expect(device.getCapabilityValue('measure_battery')).toBe(75)
  })

  it('uses the Windows active-system-battery query and its capacity output contract', async () => {
    const { device } = await laptop('windows')
    runtime.tcpOutcomes = ['connect']
    runtime.sshScenarios = [
      {
        closeCode: 0,
        execute: command => {
          expect(command).toStartWith(
            'powershell.exe -NoProfile -NonInteractive'
          )
          expect(command).toContain(
            'Get-CimInstance -Namespace root/wmi -ClassName BatteryStatus'
          )
          expect(command).toContain('Where-Object Active')
          expect(command).toContain('BatteryFullChargedCapacity')
          expect(command).toContain(
            'Where-Object InstanceName -eq $b.InstanceName'
          )
          expect(command).toContain("'{0}|{1}|{2}|mWh' -f")
          if (process.platform !== 'win32')
            return '50|10000|20000|mWh\r\n75|60000|80000|mWh\r\n'
          // Execute the real query in Windows PowerShell, substituting only CIM data.
          const fixture = `function Get-CimInstance {
            param($Namespace, $ClassName, $ErrorAction)
            if ($Namespace -ne 'root/wmi') { throw 'Unexpected namespace' }
            switch ($ClassName) {
              BatteryStatus {
                [pscustomobject]@{ InstanceName='BAT0'; Active=$true; RemainingCapacity=10000 }
                [pscustomobject]@{ InstanceName='BAT1'; Active=$true; RemainingCapacity=60000 }
                [pscustomobject]@{ InstanceName='inactive'; Active=$false; RemainingCapacity=0 }
              }
              BatteryFullChargedCapacity {
                [pscustomobject]@{ InstanceName='BAT1'; FullChargedCapacity=80000 }
                [pscustomobject]@{ InstanceName='BAT0'; FullChargedCapacity=20000 }
                [pscustomobject]@{ InstanceName='inactive'; FullChargedCapacity=100000 }
              }
              default { throw 'Unexpected battery class' }
            }
          }; `
          const script = command.slice(command.indexOf('-Command "') + 10, -1)
          const result = Bun.spawnSync([
            'powershell.exe',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            fixture + script,
          ])
          expect(result.exitCode).toBe(0)
          expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual([
            '50|10000|20000|mWh',
            '75|60000|80000|mWh',
          ])
          return result.stdout.toString()
        },
      },
    ]
    await device.onInit()
    expect(device.getCapabilityValue('measure_battery')).toBe(70)
  })

  it('clears battery telemetry when SSH output exceeds its byte limit', async () => {
    const { device } = await laptop()
    runtime.tcpOutcomes = ['connect', 'connect']
    runtime.sshScenarios = [
      { closeCode: 0, stdoutChunks: ['25|||'] },
      {
        closeCode: 0,
        stdoutChunks: ['25|||'],
        stderrChunks: ['x'.repeat(262144)],
      },
    ]
    await device.onInit()
    expect(device.getCapabilityValue('measure_battery')).toBe(25)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('measure_battery')).toBeNull()
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(runtime.sshEndCount).toBe(2)
  })

  it('clears battery telemetry when the SSH query times out and recovers', async () => {
    const { device } = await laptop()
    runtime.tcpOutcomes = ['connect', 'connect', 'connect']
    runtime.sshScenarios = [
      { closeCode: 0, stdoutChunks: ['25|||'] },
      { keepOpen: true },
      { closeCode: 0, stdoutChunks: ['25|||'] },
    ]
    await device.onInit()
    const pending = device.onSettings({
      changedKeys: ['pollIntervalSeconds'],
      newSettings: device.settings,
    })
    await Bun.sleep(0)
    const timeout = [...sshTimers.values()][0]
    expect(timeout?.ms).toBe(10000)
    timeout?.callback()
    await pending
    expect(sshTimers.size).toBe(0)
    expect(device.getCapabilityValue('measure_battery')).toBeNull()
    expect(device.getCapabilityValue('connected')).toBe(true)
    expect(runtime.sshEndCount).toBe(2)
    await runScheduledPoll(device)
    expect(device.getCapabilityValue('measure_battery')).toBe(25)
  })

  it('preserves threshold history across unrelated settings saves', async () => {
    const { device, driver } = await laptop()
    runtime.tcpOutcomes = ['connect', 'connect', 'connect']
    runtime.sshScenarios = Array.from({ length: 3 }, () => ({
      closeCode: 0,
      stdoutChunks: ['20|||'],
    }))
    await device.onInit()
    const card = driver.homey.flow.getDeviceTriggerCard(
      'computer_battery_below'
    )
    const trigger = card.runListener
    // Capture the actual previous/current state passed to the Homey card.
    const states: unknown[] = []
    Object.assign(card, {
      trigger: async (_device: unknown, _tokens: unknown, state: unknown) => {
        states.push(state)
      },
    })
    device.settings = { ...device.settings, macAddress: '11:22:33:44:55:66' }
    await device.onSettings({
      changedKeys: ['macAddress'],
      newSettings: device.settings,
    })
    expect(states[0]).toEqual({ value: 20, previous: 20 })
    expect(await trigger?.({ threshold: 30 }, states[0])).toBe(false)
    await device.onSettings({
      changedKeys: ['sshPassword'],
      newSettings: device.settings,
    })
    expect(states[1]).toEqual({ value: 20, previous: null })
    expect(await trigger?.({ threshold: 30 }, states[1])).toBe(true)
  })

  it('implements strict independent threshold entries and rejects unknown conditions', async () => {
    const { device, driver } = await laptop()
    for (const direction of ['below', 'above']) {
      const trigger = driver.triggerCards.get(
        `computer_battery_${direction}`
      )?.runListener
      const threshold = direction === 'below' ? 30 : 80
      const inside = direction === 'below' ? 29 : 81
      expect(
        await trigger?.({ threshold }, { value: threshold, previous: null })
      ).toBe(false)
      expect(
        await trigger?.({ threshold }, { value: inside, previous: threshold })
      ).toBe(true)
      expect(
        await trigger?.({ threshold }, { value: inside, previous: inside })
      ).toBe(false)
      expect(
        await trigger?.({ threshold }, { value: inside, previous: null })
      ).toBe(true)
      expect(
        await trigger?.(
          { threshold: direction === 'below' ? 20 : 90 },
          { value: inside, previous: null }
        )
      ).toBe(false)
      const condition = driver.conditionCards.get(
        `computer_battery_${direction}`
      )?.runListener
      await expect(condition?.({ device, threshold })).rejects.toThrow(
        'unknown'
      )
    }
  })
})

it('clears invalid battery output and restores fresh conditions after recovery', async () => {
  const device = createDevice({
    batteryMonitoring: true,
    ipAddress: '192.168.1.20',
    sshUsername: 'admin',
    sshPassword: 'secret',
  })
  const driver = new ComputerDriver() as unknown as FakeDriver & {
    onInit(): Promise<void>
  }
  await driver.onInit()
  Object.assign(device.homey, { flow: driver.homey.flow })
  runtime.tcpOutcomes = ['connect', 'connect', 'connect', 'connect']
  runtime.sshScenarios = [
    { closeCode: 0, stdoutChunks: ['25|||'] },
    { closeCode: 0, stdoutChunks: ['Infinity|||\n-1|||\n101|||\n|||'] },
    { closeCode: 0, stdoutChunks: ['25|||'] },
    { closeCode: 0, stdoutChunks: ['25|||'] },
  ]
  await device.onInit()
  const condition = driver.conditionCards.get(
    'computer_battery_below'
  )?.runListener
  expect(await condition?.({ device, threshold: 30 })).toBe(true)
  expect(await condition?.({ device, threshold: 25 })).toBe(false)
  await runScheduledPoll(device)
  expect(device.getCapabilityValue('measure_battery')).toBeNull()
  await expect(condition?.({ device, threshold: 30 })).rejects.toThrow(
    'unknown'
  )
  await runScheduledPoll(device)
  expect(await condition?.({ device, threshold: 30 })).toBe(true)
  await runScheduledPoll(device)
  expect(device.getCapabilityValue('measure_battery')).toBe(25)
})

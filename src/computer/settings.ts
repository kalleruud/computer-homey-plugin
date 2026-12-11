import net from 'node:net'
import os from 'node:os'

import {
  DEFAULTS,
  MAX_POLL_INTERVAL_SECONDS,
  MIN_POLL_INTERVAL_SECONDS,
} from '../constants.js'
import { ComputerDriverSettings, StartupMode, TargetOs } from '../types.js'
import { assertCustomSshCommandAllowed } from './command-safety.js'

type RawComputerSettings = {
  monitoringMethod?: unknown
  batteryMonitoring?: unknown
  ipAddress?: unknown
  macAddress?: unknown
  pollIntervalSeconds?: unknown
  startupMode?: unknown
  customPowerOnCommand?: unknown
  customShutdownCommand?: unknown
  targetOs?: unknown
  sshUsername?: unknown
  sshPrivateKey?: unknown
  sshKeyPassphrase?: unknown
  sshPassword?: unknown
  sshPort?: unknown
}

const TARGET_OPERATING_SYSTEMS: ReadonlySet<TargetOs> = new Set([
  'windows',
  'linux',
  'macos',
])

const STARTUP_MODES: ReadonlySet<StartupMode> = new Set(['wol', 'ssh'])

const ERROR_KEYS = {
  computerIpRequired: 'errors.computerIpRequired',
  computerIpInvalid: 'errors.computerIpInvalid',
  computerMacRequired: 'errors.computerMacRequired',
  computerMacInvalid: 'errors.computerMacInvalid',
  sshPortInvalid: 'errors.sshPortInvalid',
  sshUsernameRequired: 'errors.sshUsernameRequired',
  sshPasswordRequired: 'errors.sshPasswordRequired',
} as const

type ErrorKey = (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS]

export function getComputerSettings(
  settings: RawComputerSettings
): ComputerDriverSettings {
  return {
    monitoringMethod:
      settings.monitoringMethod === 'icmp' ? 'icmp' : 'ssh-ping',
    batteryMonitoring: settings.batteryMonitoring === true,
    ipAddresses: parseCommaSeparatedSegments(settings.ipAddress),
    macAddresses: parseCommaSeparatedSegments(settings.macAddress),
    pollIntervalSeconds: clampPollInterval(settings.pollIntervalSeconds),
    startupMode: getStartupMode(settings.startupMode),
    customPowerOnCommand: getTrimmedString(settings.customPowerOnCommand),
    customShutdownCommand: getTrimmedString(settings.customShutdownCommand),
    targetOs: getTargetOs(settings.targetOs),
    sshUsername: getTrimmedString(settings.sshUsername),
    sshPassword: getTrimmedString(settings.sshPassword),
    sshPrivateKey: getTrimmedString(settings.sshPrivateKey).replaceAll(
      /\r\n?/g,
      '\n'
    ),
    sshKeyPassphrase:
      typeof settings.sshKeyPassphrase === 'string'
        ? settings.sshKeyPassphrase
        : '',
    sshPort: getPort(settings.sshPort),
  }
}

const DROPDOWN_SETTING_KEYS = [
  'monitoringMethod',
  'startupMode',
  'targetOs',
] as const

type DropdownSettingKey = (typeof DROPDOWN_SETTING_KEYS)[number]

/**
 * Devices paired before a dropdown setting existed have no stored value for
 * it, so Homey shows "–". Returns the effective values for each dropdown whose
 * stored value is missing or invalid, so they can be written back.
 */
export function getDropdownSettingRepairs(
  settings: RawComputerSettings
): Partial<Record<DropdownSettingKey, string>> {
  const effective = getComputerSettings(settings)
  const repairs: Partial<Record<DropdownSettingKey, string>> = {}
  for (const key of DROPDOWN_SETTING_KEYS) {
    if (settings[key] !== effective[key]) {
      repairs[key] = effective[key]
    }
  }
  return repairs
}

/**
 * Returns the addresses a Wake-on-LAN packet for `ipAddress` is sent to: the
 * directed broadcast of the Homey subnet that contains the computer (a /24
 * guess when none does), plus the limited broadcast so the packet still
 * reaches the local segment if that guess is wrong.
 */
export function getWolBroadcastAddresses(ipAddress: string): string[] {
  return [
    ...new Set([
      inferWolBroadcastAddress(ipAddress),
      DEFAULTS.WOL_BROADCAST_ADDRESS,
    ]),
  ]
}

function inferWolBroadcastAddress(ipAddress: string): string {
  if (net.isIP(ipAddress) !== 4) {
    return DEFAULTS.WOL_BROADCAST_ADDRESS
  }

  const target = ipv4ToNumber(ipAddress)
  for (const networkInterface of Object.values(os.networkInterfaces()).flat()) {
    if (networkInterface?.family !== 'IPv4' || networkInterface.internal) {
      continue
    }

    const mask = ipv4ToNumber(networkInterface.netmask)
    if ((ipv4ToNumber(networkInterface.address) & mask) === (target & mask)) {
      return numberToIpv4((target & mask) | ~mask)
    }
  }

  const octets = ipAddress.split('.')
  octets[3] = '255'
  return octets.join('.')
}

function ipv4ToNumber(ipAddress: string): number {
  return ipAddress
    .split('.')
    .reduce((value, octet) => (value << 8) | Number(octet), 0)
}

function numberToIpv4(value: number): string {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 0xff).join('.')
}

export function getPollIntervalMs(settings: ComputerDriverSettings): number {
  return settings.pollIntervalSeconds * 1000
}

export function getProbeValidationError(
  settings: ComputerDriverSettings,
  validateSsh = settings.monitoringMethod !== 'icmp'
): ErrorKey | null {
  const ipValidationError = getIpAddressesValidationError(settings.ipAddresses)
  if (ipValidationError) {
    return ipValidationError
  }

  if (validateSsh && !isValidPort(settings.sshPort)) {
    return ERROR_KEYS.sshPortInvalid
  }

  return null
}

export function assertCanWake(settings: ComputerDriverSettings) {
  if (settings.startupMode === 'ssh') {
    assertSshCredentials(settings)
    if (settings.customPowerOnCommand.length > 0) {
      assertCustomSshCommandAllowed(settings.customPowerOnCommand)
    }
    return
  }

  const ipValidationError = getIpAddressesValidationError(settings.ipAddresses)
  if (ipValidationError) {
    throw new Error(ipValidationError)
  }

  if (settings.macAddresses.length === 0) {
    throw new Error(ERROR_KEYS.computerMacRequired)
  }

  for (const macAddress of settings.macAddresses) {
    if (!isValidMacAddress(macAddress)) {
      throw new Error(ERROR_KEYS.computerMacInvalid)
    }
  }

  if (settings.customPowerOnCommand.length > 0) {
    assertCustomSshCommandAllowed(settings.customPowerOnCommand)
  }
}

export function assertCanShutdown(settings: ComputerDriverSettings) {
  assertSshCredentials(settings)

  if (settings.customShutdownCommand.length > 0) {
    assertCustomSshCommandAllowed(settings.customShutdownCommand)
  }
}

function assertSshCredentials(settings: ComputerDriverSettings) {
  const validationError = getProbeValidationError(settings, true)
  if (validationError) {
    throw new Error(validationError)
  }

  if (settings.sshUsername.length === 0) {
    throw new Error(ERROR_KEYS.sshUsernameRequired)
  }

  if (!settings.sshPrivateKey && settings.sshPassword.length === 0) {
    throw new Error(ERROR_KEYS.sshPasswordRequired)
  }
}

export function parseMacAddress(macAddress: string): Buffer {
  const normalizedMacAddress = macAddress.replaceAll(/[^a-fA-F0-9]/g, '')

  if (normalizedMacAddress.length !== 12) {
    throw new Error(ERROR_KEYS.computerMacInvalid)
  }

  return Buffer.from(normalizedMacAddress, 'hex')
}

function clampPollInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULTS.POLL_INTERVAL_SECONDS
  }

  return Math.max(
    MIN_POLL_INTERVAL_SECONDS,
    Math.min(MAX_POLL_INTERVAL_SECONDS, Math.trunc(value))
  )
}

function getPort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULTS.SSH_PORT
  }

  return Math.trunc(value)
}

function getTargetOs(value: unknown): TargetOs {
  if (
    typeof value === 'string' &&
    TARGET_OPERATING_SYSTEMS.has(value as TargetOs)
  ) {
    return value as TargetOs
  }

  return 'linux'
}

function getStartupMode(value: unknown): StartupMode {
  if (typeof value === 'string' && STARTUP_MODES.has(value as StartupMode)) {
    return value as StartupMode
  }

  return 'wol'
}

function getTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseCommaSeparatedSegments(value: unknown): string[] {
  if (typeof value !== 'string') {
    return []
  }

  return value
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
}

function isValidMacAddress(value: string): boolean {
  return value.replaceAll(/[^a-fA-F0-9]/g, '').length === 12
}

function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

function getIpAddressesValidationError(ipAddresses: string[]): ErrorKey | null {
  if (ipAddresses.length === 0) {
    return ERROR_KEYS.computerIpRequired
  }

  for (const ipAddress of ipAddresses) {
    if (net.isIP(ipAddress) !== 4) {
      return ERROR_KEYS.computerIpInvalid
    }
  }

  return null
}

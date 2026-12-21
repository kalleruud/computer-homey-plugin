# Computer

Wake, monitor, and power down your computer from Homey.

## Features

- Start a computer with Wake-on-LAN, or over SSH with an optional custom power-on command.
- Shut down the computer over SSH, with an optional custom shutdown command.
- Monitor whether the computer is reachable, using ICMP (ping), SSH, or SSH with ICMP fallback.
- Show power state and uptime as device capabilities.
- Monitor laptop battery level, with Flows that trigger on configurable thresholds.
- Authenticate SSH with a password or a private key, including encrypted keys.
- Create Flows that start, shut down, or check selected computers.
- Add multiple computers, each with their own IP, MAC, and SSH settings. Comma-separated IP and MAC lists are supported.
- Available in English and Norwegian.

# Setup

1. Log in
   ```bash
   bunx homey login
   ```
1. Select the Homey used for development
   ```bash
   bunx homey select
   ```
1. Install and run Docker Desktop
   ```bash
   brew install docker
   ```
1. Install dependencies
   ```bash
   bun install
   ```
1. Generate the app manifest
   ```bash
   bun run app:build
   ```
1. Run the app
   ```bash
   bun run dev
   ```

## Device setup

1. Add a `Computer` device in Homey.
1. Open the device settings and enter the computer IP address and MAC address.
1. Select the target operating system.
1. If you want remote shutdown, enter the SSH username, password, and port.
1. Test the on/off control from Homey.

## Monitoring method

- **ICMP only (default)** sends a ping to each address. A firewall that blocks ping can make an awake computer appear offline.
- **SSH only** checks whether the configured SSH port accepts a TCP connection without logging in.
- **SSH with ICMP fallback** checks the SSH port on each address first. If none respond, Homey pings all addresses. A ping reply marks the computer online with an SSH warning.

Any responding address counts as online. Computers previously set to **SSH + ping** use the fallback mode. Select **ICMP only** to avoid SSH status checks. Network traffic can still wake some computers, and optional battery monitoring and SSH power commands still use SSH.

## Notes

- Wake-on-LAN must be enabled in the computer BIOS or UEFI and operating system.
- Windows requires a running OpenSSH server for SSH features.
- Linux and macOS shutdown uses `sudo shutdown -h now`, so the configured SSH account must be allowed to run that command.

# Credits

- [App icon](https://unsplash.com/illustrations/a-simple-black-and-white-computer-icon-uKxKGmoiW9g) by [Boxicons](https://unsplash.com/@boxicons/illustrations)
- [Store photo](https://unsplash.com/photos/white-and-black-hp-laptop-hRI8f-2WyDw) by [John M. Smith](https://unsplash.com/@john_smith)
- [Driver photo](https://unsplash.com/photos/a-computer-monitor-sitting-on-top-of-a-desk-3ttxeT6-Flo) by [ichwar -](https://unsplash.com/@ilmuktigraphic)

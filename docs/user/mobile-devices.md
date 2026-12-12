# Use Fire Tools on your phone or tablet

The Fire Tools desktop app can serve the app to your phone or tablet. The
device opens Fire Tools in its browser, shows the data stored on your
computer, and saves what you change there back to the computer. Nothing is
uploaded to a server: the device talks to your computer directly, over your
Wi-Fi or over [Tailscale](https://tailscale.com/).

This is off by default. Your computer stays the place where the data lives;
a paired device is a second screen for it.

## What you need

- The Fire Tools desktop app, open on your computer, using its built-in
  database (not a custom backend).
- A phone or tablet with a current browser.
- Either both on the same Wi-Fi or wired network, or Tailscale installed on
  both and signed in to the same tailnet. You can allow both at once.

## Choose how devices connect

Go to **Settings > Mobile devices**, turn on **Allow paired mobile devices**
and pick a **Connection**.

| | Wi-Fi or local network | Tailscale | Both |
| --- | --- | --- | --- |
| Works | at home, on the same network | anywhere both devices have internet | both ways |
| Encrypted in transit | No | Yes | Yes over Tailscale, no over Wi-Fi |
| Setup | none | one command, once | none; one command for an `https://` address |
| Opens a port on your network | Yes, while the setting is on | No | Yes, while the setting is on |

### Wi-Fi or local network

Nothing else to set up. Settings shows the **Address for devices**, such as
`http://192.168.1.20:47821`.

The connection is not encrypted, so someone else on the same network could
read your data while it travels. Use it only on a network you trust, such as
your home Wi-Fi, and never on public or shared Wi-Fi. Your computer's firewall
may ask whether Fire Tools may accept incoming connections: allow it for
private networks.

### Tailscale

Fire Tools listens only on this computer, and
[Tailscale Serve](https://tailscale.com/kb/1312/serve) forwards an
`https://<computer>.<tailnet>.ts.net` address to it. Only devices in your
tailnet that your access rules allow can open it.

1. Install Tailscale on the computer and on the device, and sign in to the
   same tailnet on both.
2. In **Settings > Mobile devices**, choose **Tailscale**. Settings shows the
   command to run, normally:

   ```sh
   tailscale serve --bg 47821
   ```

3. Run it once in a terminal on the computer, then choose **Check again**.
   Settings then shows the address Tailscale Serve forwards to Fire Tools.

Fire Tools reads your Tailscale status but never changes your Tailscale
configuration; you run the command yourself. The forwarding keeps working
after a restart. To stop it, run the command Settings shows under the status,
normally `tailscale serve --https=443 off`.

If Tailscale Serve already uses port 443 for another program, Settings
suggests a command with another HTTPS port. If you forward to this computer in
a different way, enter that `https://` address under **Address for devices
(optional)**.

Do not publish the address with Tailscale Funnel. Funnel makes it reachable
from the whole internet, and Settings warns when it detects that.

### Both

Choose **Both** to use Tailscale on top of your Wi-Fi: devices at home connect
over the local network, and devices in your tailnet connect through Tailscale
from anywhere. Settings lists every address, each marked **Tailscale** or
**Wi-Fi**, and the pairing screen lets you pick which one the QR code uses.
The Tailscale address comes first.

- With Tailscale installed and connected, devices in your tailnet can connect
  right away at this computer's tailnet address, such as
  `http://100.101.102.103:47821`. Tailscale encrypts that connection between
  your devices, so no extra setup is needed.
- For an `https://<computer>.<tailnet>.ts.net` address, run the Tailscale
  Serve command as described above. Settings then shows that address instead.
  The web app in a phone browser works best with it, because browsers enable
  some features (such as the camera) only on `https://` addresses.
- Without Tailscale, **Both** behaves like **Wi-Fi or local network** and
  Settings says what is missing.

What applies to Wi-Fi still applies here: the port is open on your local
network and that part is not encrypted. Choose **Tailscale** alone if nothing
should be reachable from the local network.

The Android app follows the computer by itself: it learns every address when it
pairs, uses Wi-Fi or Tailscale depending on which one answers, and switches
when you leave home or come back. Before it uses an address it checks that the
computer behind it is the one it was paired with. Tailscale must be connected
on the phone for the Tailscale address to work.

A phone browser keeps its pairing per address: paired through the Wi-Fi
address, it pairs once more to use the Tailscale address.

## Pair a device

1. Under **Pair a device**, choose what the device may do:
   - **View and edit**: changes made on the device are saved to the computer.
   - **View only**: the device shows your data but cannot change it.
2. Choose **Show pairing code**.
3. Scan the QR code with the device's camera. Or open the **Address for
   devices** in the device's browser and type the code.

The code works once, for one device, for 10 minutes. After five wrong codes
it is cancelled and you need a new one. The device then appears under
**Paired devices** with its name and when it last connected.

To keep Fire Tools handy, add the page to the device's home screen from the
browser menu.

## Which copy wins

There is one copy of your data that counts: the one on your computer. A
device that pairs for the first time has no data and simply loads the
computer's.

If a device already holds Fire Tools data that differs from the computer's
(for example after it was paired with another computer), it asks once which
copy to keep:

- **Use the computer's copy** (desktop first): the device's copy is replaced.
- **Replace the computer's data with this device's copy** (mobile first): the
  computer first writes a backup of its database, then takes the device's
  data. If the backup fails, nothing is replaced. Backups are listed on the
  computer under **Settings > Updater & Backups**.

After that, changes flow both ways while the app is open on both: an edit on
the device reaches the computer within seconds, and an edit on the computer
appears on the device within seconds. Fire Tools does not merge two different
histories into one, which is why it asks you to pick a copy instead.

A **View only** device never asks and never writes. If you try to change
something there, the change is refused and the device shows the computer's
data again.

## Away from the computer

Opening Fire Tools on the device needs the computer to be on, with Fire Tools
open and reachable. If the connection drops while the app is open on the
device, you can keep working: changes are kept in that browser and sent when
the computer is reachable again.

## Remove a device

- On the computer: **Settings > Mobile devices > Paired devices > Remove**.
  The device cannot connect any more, at once. The copy of your data already
  stored in its browser stays there until it is erased on the device.
- On the device: **Settings > This device > Unpair this device**. This also
  erases the Fire Tools data stored in that browser. Changes that have not
  reached the computer yet are lost, and the device tells you how many.

Turning **Allow paired mobile devices** off stops all devices from
connecting but keeps them paired, so they work again when you turn it back
on. Remove a device you no longer use or have lost.

## What a paired device can and cannot do

- It can read and, with **View and edit**, change everything the app shows:
  settings, FIRE calculator inputs, asset allocation, expenses and net worth.
  This also holds when the database is protected with a passphrase, as long
  as it is unlocked on the computer.
- It cannot use the desktop-only functions: backups and restore, database
  encryption, updates and receipt scanning from a second phone.
- Each device has its own access token. The computer stores only a
  fingerprint of it, and removing the device makes the token useless.
- The browser on the device keeps a copy of your data. Pair only devices you
  own, and protect them with a screen lock.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| The device cannot open the address | Check that Fire Tools is open on the computer, that the setting is on, and that both are on the same network or tailnet. On Wi-Fi, allow Fire Tools in the computer's firewall. Guest Wi-Fi networks often block devices from reaching each other. |
| "Port 47821 is used by another program" | Enter another **Port** in Settings. With Tailscale, run the new command Settings shows. |
| "This code is not valid or has expired" | Show a new pairing code on the computer. |
| "This device is no longer paired" | It was removed on the computer. Pair it again, or erase its data from that screen. |
| Tailscale is "installed but not connected" | Open Tailscale on the computer and sign in, then **Check again**. |
| The address changed | Your computer got a new address on the Wi-Fi. The Android app picks it up by itself when it can still reach the computer another way (with **Both**, through Tailscale); otherwise pair again. In a browser, open the new address and pair again: a browser keeps the pairing per address. Tailscale addresses do not change. |

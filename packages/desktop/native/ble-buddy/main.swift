// Orvlet hardware buddy helper: CoreBluetooth central for Orvlet Buddy devices
// (specs/ble-hardware-buddy.md). Main starts it only after the user turns the buddy on and scans or
// connects; creating the central manager is when macOS shows the Bluetooth permission prompt.
// Commands arrive as JSON lines on stdin, events leave as JSON lines on stdout. It scans only for the
// Orvlet Buddy service, connects to the one device the user picked, writes the status and forwards
// button presses. It exits when stdin closes.

import CoreBluetooth
import Foundation

func emit(_ line: String) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

final class BuddyCentral: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    private var manager: CBCentralManager!
    private var discovered: [UUID: CBPeripheral] = [:]
    private var peripheral: CBPeripheral?
    private var statusCharacteristic: CBCharacteristic?
    private var buttonCharacteristic: CBCharacteristic?
    private var pendingStatus: Data?
    private var statusWriteInFlight = false
    private var connectionReady = false
    private var pendingConnect: UUID?
    private var pendingScanSeconds: Int?
    private var scanActive = false
    private var scanGeneration = 0
    private let serviceUUID = CBUUID(string: BuddyProfile.service)
    private let statusUUID = CBUUID(string: BuddyProfile.status)
    private let buttonUUID = CBUUID(string: BuddyProfile.button)

    override init() {
        super.init()
        manager = CBCentralManager(delegate: self, queue: .main)
    }

    func handle(_ command: BuddyCommand) {
        switch command {
        case .scan(let seconds):
            guard manager.state == .poweredOn else {
                switch manager.state {
                case .poweredOn:
                    // Unreachable after the guard; kept so the switch is exhaustive.
                    startScan(seconds)
                case .unknown, .resetting:
                    pendingScanSeconds = seconds
                case .poweredOff, .unauthorized, .unsupported:
                    pendingScanSeconds = nil
                    emit(scanDoneEvent())
                @unknown default:
                    pendingScanSeconds = nil
                    emit(scanDoneEvent())
                }
                return
            }
            startScan(seconds)
        case .connect(let id):
            guard let uuid = UUID(uuidString: id) else { return }
            if manager.state == .unsupported {
                emit(errorEvent("Bluetooth is not supported on this Mac."))
                return
            }
            guard manager.state == .poweredOn else {
                pendingConnect = uuid
                return
            }
            connect(uuid)
        case .disconnect:
            if let peripheral { manager.cancelPeripheralConnection(peripheral) }
        case .status(let mood, let running, let needsYou, let title):
            pendingStatus = encodeBuddyStatus(mood: mood, running: running, needsYou: needsYou, title: title)
            flushPendingStatus()
        case .quit:
            exit(0)
        }
    }

    private func startScan(_ seconds: Int) {
        scanGeneration += 1
        let generation = scanGeneration
        manager.stopScan()
        scanActive = true
        manager.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds)) { [weak self] in
            guard let self, self.scanGeneration == generation, self.scanActive else { return }
            self.manager.stopScan()
            self.scanActive = false
            self.scanGeneration += 1
            emit(scanDoneEvent())
        }
    }

    private func isActive(_ candidate: CBPeripheral) -> Bool {
        peripheral === candidate
    }

    private func connect(_ uuid: UUID) {
        let known = discovered[uuid] ?? manager.retrievePeripherals(withIdentifiers: [uuid]).first
        guard let target = known else {
            emit(errorEvent("That device is not in range. Scan again."))
            return
        }
        if let active = peripheral, active.identifier == uuid {
            if active.state == .connecting || active.state == .connected { return }
        }
        if let active = peripheral, active.identifier != uuid {
            manager.cancelPeripheralConnection(active)
        }
        peripheral = target
        statusCharacteristic = nil
        buttonCharacteristic = nil
        statusWriteInFlight = false
        connectionReady = false
        target.delegate = self
        manager.connect(target)
    }

    private func failConnection(_ target: CBPeripheral, message: String) {
        guard isActive(target) else { return }
        connectionReady = false
        statusCharacteristic = nil
        buttonCharacteristic = nil
        statusWriteInFlight = false
        emit(errorEvent(message))
        manager.cancelPeripheralConnection(target)
    }

    private func flushPendingStatus() {
        guard connectionReady,
              let peripheral,
              let characteristic = statusCharacteristic,
              let data = pendingStatus else { return }

        if characteristic.properties.contains(.write) {
            guard !statusWriteInFlight else { return }
            pendingStatus = nil
            statusWriteInFlight = true
            peripheral.writeValue(data, for: characteristic, type: .withResponse)
            return
        }

        guard characteristic.properties.contains(.writeWithoutResponse),
              peripheral.canSendWriteWithoutResponse else { return }
        pendingStatus = nil
        peripheral.writeValue(data, for: characteristic, type: .withoutResponse)
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let name: String
        switch central.state {
        case .poweredOn: name = "poweredOn"
        case .poweredOff: name = "poweredOff"
        case .unauthorized: name = "unauthorized"
        case .unsupported: name = "unsupported"
        case .resetting: name = "resetting"
        default: name = "unknown"
        }
        emit(stateEvent(name))
        guard central.state == .poweredOn else {
            if central.state == .poweredOff || central.state == .unauthorized || central.state == .unsupported {
                if pendingScanSeconds != nil {
                    pendingScanSeconds = nil
                    emit(scanDoneEvent())
                }
                if scanActive {
                    manager.stopScan()
                    scanActive = false
                    scanGeneration += 1
                    emit(scanDoneEvent())
                }
                if central.state == .unsupported { pendingConnect = nil }
            }
            return
        }
        if let seconds = pendingScanSeconds {
            pendingScanSeconds = nil
            startScan(seconds)
        }
        if let uuid = pendingConnect {
            pendingConnect = nil
            connect(uuid)
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
        discovered[peripheral.identifier] = peripheral
        let name = peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? "Orvlet Buddy"
        emit(deviceEvent(id: peripheral.identifier.uuidString, name: name, rssi: RSSI.intValue))
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard isActive(peripheral) else { return }
        peripheral.discoverServices([serviceUUID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard isActive(peripheral) else { return }
        statusCharacteristic = nil
        buttonCharacteristic = nil
        statusWriteInFlight = false
        connectionReady = false
        self.peripheral = nil
        emit(errorEvent("Could not connect: \(error?.localizedDescription ?? "unknown error")"))
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        guard isActive(peripheral) else { return }
        statusCharacteristic = nil
        buttonCharacteristic = nil
        statusWriteInFlight = false
        connectionReady = false
        self.peripheral = nil
        emit(disconnectedEvent(error?.localizedDescription ?? "disconnected"))
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard isActive(peripheral) else { return }
        guard error == nil,
              let service = peripheral.services?.first(where: { $0.uuid == serviceUUID }) else {
            let message = error?.localizedDescription ?? "The device does not offer the Orvlet Buddy service."
            failConnection(peripheral, message: message)
            return
        }
        peripheral.discoverCharacteristics([statusUUID, buttonUUID], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard isActive(peripheral) else { return }
        guard error == nil else {
            failConnection(peripheral, message: error?.localizedDescription ?? "Could not read the Orvlet Buddy characteristics.")
            return
        }

        let characteristics = service.characteristics ?? []
        guard let status = characteristics.first(where: { $0.uuid == statusUUID }),
              let button = characteristics.first(where: { $0.uuid == buttonUUID }) else {
            failConnection(peripheral, message: "That device is missing the Orvlet Buddy status or button characteristic.")
            return
        }
        let capabilities = BuddyGattCapabilities(
            statusWrite: status.properties.contains(.write),
            statusWriteWithoutResponse: status.properties.contains(.writeWithoutResponse),
            buttonNotify: button.properties.contains(.notify),
            buttonIndicate: button.properties.contains(.indicate)
        )
        guard capabilities.isUsable else {
            failConnection(peripheral, message: "That device cannot write status and report button notifications required by Orvlet Buddy.")
            return
        }

        statusCharacteristic = status
        buttonCharacteristic = button
        peripheral.setNotifyValue(true, for: button)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard isActive(peripheral), characteristic.uuid == buttonUUID else { return }
        guard error == nil, characteristic.isNotifying else {
            let message = error?.localizedDescription ?? "The device could not enable Orvlet Buddy button notifications."
            failConnection(peripheral, message: message)
            return
        }
        guard !connectionReady else { return }
        connectionReady = true
        emit(connectedEvent(id: peripheral.identifier.uuidString, name: peripheral.name ?? "Orvlet Buddy"))
        flushPendingStatus()
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard isActive(peripheral), characteristic.uuid == statusUUID, statusWriteInFlight else { return }
        statusWriteInFlight = false
        if let error {
            failConnection(peripheral, message: "Could not send buddy status: \(error.localizedDescription)")
            return
        }
        flushPendingStatus()
    }

    func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
        guard isActive(peripheral) else { return }
        flushPendingStatus()
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard isActive(peripheral), connectionReady,
              characteristic.uuid == buttonUUID,
              let value = characteristic.value,
              let button = decodeBuddyButton(value) else { return }
        emit(buttonEvent(button))
    }
}

signal(SIGPIPE, SIG_IGN)
if CommandLine.arguments.dropFirst().first == "--version" {
    emit("1.0.0")
    exit(0)
}
let central = BuddyCentral()
let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
        do {
            let command = try parseBuddyCommand(line)
            DispatchQueue.main.async { central.handle(command) }
        } catch let failure as BuddyCommandError {
            emit(errorEvent(failure.message))
        } catch {
            emit(errorEvent("Bad command."))
        }
    }
    exit(0)
}
reader.start()
RunLoop.main.run()

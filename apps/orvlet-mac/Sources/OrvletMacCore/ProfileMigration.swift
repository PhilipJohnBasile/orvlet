import CryptoKit
import Foundation

public enum ProfilePaths {
    public static let macProfileDirectoryName = "OrvletMac"
    public static let electronProfileDirectoryName = "Orvlet"

    public static func defaultMacRoot(applicationSupport: URL) -> URL {
        applicationSupport.appending(path: macProfileDirectoryName, directoryHint: .isDirectory)
    }

    public static func defaultElectronRoot(applicationSupport: URL) -> URL {
        applicationSupport.appending(path: electronProfileDirectoryName, directoryHint: .isDirectory)
    }
}

public enum ProfileMigrationError: Error, Equatable, Sendable {
    case invalidPath(String)
    case sameOrNestedDirectory
    case sourceNotDirectory
    case alreadyMigrated(migrationId: String)
    case verificationFailed(relativePath: String)
    case receiptMissing
    case receiptInvalid
    case alreadyRolledBack
    case backupMissing(relativePath: String)
    case ioFailed(String)
}

public enum ProfileMigrationStatus: String, Codable, Equatable, Sendable {
    case completed
    case rolledBack
}

public struct ProfileMigrationFileRecord: Codable, Equatable, Sendable {
    public let relativePath: String
    public let byteCount: Int64
    public let sha256: String

    public init(relativePath: String, byteCount: Int64, sha256: String) {
        self.relativePath = relativePath
        self.byteCount = byteCount
        self.sha256 = sha256
    }
}

public struct ProfileMigrationBackupRecord: Codable, Equatable, Sendable {
    public let relativePath: String
    public let backupRelativePath: String
    public let byteCount: Int64
    public let sha256: String

    public init(relativePath: String, backupRelativePath: String, byteCount: Int64, sha256: String) {
        self.relativePath = relativePath
        self.backupRelativePath = backupRelativePath
        self.byteCount = byteCount
        self.sha256 = sha256
    }
}

public struct ProfileMigrationReceipt: Codable, Equatable, Sendable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let migrationId: String
    public let createdAtISO8601: String
    public var rolledBackAtISO8601: String?
    public let sourceRootPath: String
    public let targetRootPath: String
    public let targetDataPath: String
    public let backupRootPath: String
    public let copiedEntries: [ProfileMigrationFileRecord]
    public let overwrittenBackups: [ProfileMigrationBackupRecord]
    public let createdDirectories: [String]
    public var status: ProfileMigrationStatus

    public init(
        schemaVersion: Int = ProfileMigrationReceipt.currentSchemaVersion,
        migrationId: String,
        createdAtISO8601: String,
        rolledBackAtISO8601: String? = nil,
        sourceRootPath: String,
        targetRootPath: String,
        targetDataPath: String,
        backupRootPath: String,
        copiedEntries: [ProfileMigrationFileRecord],
        overwrittenBackups: [ProfileMigrationBackupRecord],
        createdDirectories: [String],
        status: ProfileMigrationStatus
    ) {
        self.schemaVersion = schemaVersion
        self.migrationId = migrationId
        self.createdAtISO8601 = createdAtISO8601
        self.rolledBackAtISO8601 = rolledBackAtISO8601
        self.sourceRootPath = sourceRootPath
        self.targetRootPath = targetRootPath
        self.targetDataPath = targetDataPath
        self.backupRootPath = backupRootPath
        self.copiedEntries = copiedEntries
        self.overwrittenBackups = overwrittenBackups
        self.createdDirectories = createdDirectories
        self.status = status
    }
}

public struct ProfileSourceIntegrityReport: Equatable, Sendable {
    public let checkedFileCount: Int
    public let intact: Bool
    public let mismatchedPaths: [String]

    public init(checkedFileCount: Int, intact: Bool, mismatchedPaths: [String]) {
        self.checkedFileCount = checkedFileCount
        self.intact = intact
        self.mismatchedPaths = mismatchedPaths
    }
}

public struct ProfileRollbackResult: Equatable, Sendable {
    public let migrationId: String
    public let removedFileCount: Int
    public let restoredBackupCount: Int
    public let sourceIntegrity: ProfileSourceIntegrityReport
    public let receipt: ProfileMigrationReceipt

    public init(
        migrationId: String,
        removedFileCount: Int,
        restoredBackupCount: Int,
        sourceIntegrity: ProfileSourceIntegrityReport,
        receipt: ProfileMigrationReceipt
    ) {
        self.migrationId = migrationId
        self.removedFileCount = removedFileCount
        self.restoredBackupCount = restoredBackupCount
        self.sourceIntegrity = sourceIntegrity
        self.receipt = receipt
    }
}

/// MAC-18: Explicit, non-destructive, reversible profile migration engine from an Electron `Orvlet`
/// data root into `OrvletMac` (`~/Library/Application Support/OrvletMac`).
///
/// Guarantees:
/// 1. The default `OrvletMac` profile remains independent unless migration is explicitly requested.
/// 2. The source Electron profile is opened strictly read-only and is NEVER modified or deleted.
/// 3. Every copied file is SHA-256 verified against the source before committing an atomic receipt.
/// 4. Pre-existing target files are backed up with SHA-256 verification and restored cleanly on rollback.
public enum ProfileMigrationEngine {
    public static let receiptFileName = "profile-migration-receipt.json"
    private static let backupsDirectoryName = ".orvlet-migration-backups"
    private static let stagingPrefix = ".orvlet-migration-staging-"

    /// Transient Electron/Chromium cache and lock artifacts excluded from migration.
    private static let skippedTopLevelOrComponentNames: Set<String> = [
        ".DS_Store",
        "Cache",
        "Code Cache",
        "Crashpad",
        "DawnCache",
        "DawnGraphiteCache",
        "DawnWebGPUCache",
        "GPUCache",
        "GrShaderCache",
        "LOCK",
        "SingletonCookie",
        "SingletonLock",
        "SingletonSocket",
    ]

    public static func receiptURL(in targetMacRoot: URL) -> URL {
        targetMacRoot.appending(path: receiptFileName, directoryHint: .notDirectory)
    }

    public static func loadReceipt(
        in targetMacRoot: URL,
        fileManager: FileManager = .default
    ) -> ProfileMigrationReceipt? {
        let url = receiptURL(in: targetMacRoot)
        guard fileManager.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let receipt = try? JSONDecoder().decode(ProfileMigrationReceipt.self, from: data),
              receipt.schemaVersion == ProfileMigrationReceipt.currentSchemaVersion else {
            return nil
        }
        return receipt
    }

    /// Copies eligible regular files from `sourceElectronRoot` into `targetMacRoot/data`
    /// with atomic staging, SHA-256 verification, overwritten-file backup, and an atomic receipt.
    public static func migrate(
        from sourceElectronRoot: URL,
        to targetMacRoot: URL,
        migrationId: String = UUID().uuidString,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) throws -> ProfileMigrationReceipt {
        guard BridgeValue.isAbsolutePath(sourceElectronRoot.path) else {
            throw ProfileMigrationError.invalidPath(sourceElectronRoot.path)
        }
        guard BridgeValue.isAbsolutePath(targetMacRoot.path) else {
            throw ProfileMigrationError.invalidPath(targetMacRoot.path)
        }

        let canonicalSource = sourceElectronRoot.standardizedFileURL.resolvingSymlinksInPath()
        let canonicalTarget = targetMacRoot.standardizedFileURL.resolvingSymlinksInPath()
        if isSameOrNested(canonicalSource, canonicalTarget) {
            throw ProfileMigrationError.sameOrNestedDirectory
        }

        var sourceIsDir: ObjCBool = false
        guard fileManager.fileExists(atPath: canonicalSource.path, isDirectory: &sourceIsDir),
              sourceIsDir.boolValue else {
            throw ProfileMigrationError.sourceNotDirectory
        }

        if let existing = loadReceipt(in: canonicalTarget, fileManager: fileManager),
           existing.status == .completed {
            throw ProfileMigrationError.alreadyMigrated(migrationId: existing.migrationId)
        }

        let targetDataRoot = canonicalTarget.appending(path: "data", directoryHint: .isDirectory)
        let stagingRoot = canonicalTarget.appending(path: "\(stagingPrefix)\(migrationId)", directoryHint: .isDirectory)
        let backupRoot = canonicalTarget
            .appending(path: backupsDirectoryName, directoryHint: .isDirectory)
            .appending(path: migrationId, directoryHint: .isDirectory)

        try fileManager.createDirectory(
            at: canonicalTarget,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try fileManager.createDirectory(
            at: targetDataRoot,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try fileManager.createDirectory(
            at: stagingRoot,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? fileManager.removeItem(at: stagingRoot) }

        let sourceRelativeFiles = try collectEligibleRegularFiles(in: canonicalSource, fileManager: fileManager)
        var stagedRecords: [ProfileMigrationFileRecord] = []

        // Phase 1: Stage copies and SHA-256 verify every file against source (source is read-only).
        for relativePath in sourceRelativeFiles {
            let sourceFile = canonicalSource.appending(path: relativePath, directoryHint: .notDirectory)
            let stagedFile = stagingRoot.appending(path: relativePath, directoryHint: .notDirectory)
            try fileManager.createDirectory(
                at: stagedFile.deletingLastPathComponent(),
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            let sourceDigest = try sha256AndSize(of: sourceFile)
            try fileManager.copyItem(at: sourceFile, to: stagedFile)
            let stagedDigest = try sha256AndSize(of: stagedFile)
            guard sourceDigest == stagedDigest else {
                throw ProfileMigrationError.verificationFailed(relativePath: relativePath)
            }
            stagedRecords.append(ProfileMigrationFileRecord(
                relativePath: relativePath,
                byteCount: stagedDigest.byteCount,
                sha256: stagedDigest.sha256
            ))
        }

        // Phase 2: Back up any pre-existing target files that would be overwritten, then move staged files in.
        var backups: [ProfileMigrationBackupRecord] = []
        var createdDirectories: [String] = []
        var committedRelativePaths: [String] = []

        do {
            for record in stagedRecords {
                let destination = targetDataRoot.appending(path: record.relativePath, directoryHint: .notDirectory)
                let staged = stagingRoot.appending(path: record.relativePath, directoryHint: .notDirectory)

                let missingDirs = missingRelativeDirectories(
                    forRelativeFilePath: record.relativePath,
                    under: targetDataRoot,
                    fileManager: fileManager
                )
                for dir in missingDirs where !createdDirectories.contains(dir) {
                    createdDirectories.append(dir)
                }
                try fileManager.createDirectory(
                    at: destination.deletingLastPathComponent(),
                    withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700]
                )

                if fileManager.fileExists(atPath: destination.path) {
                    let existingDigest = try sha256AndSize(of: destination)
                    let backupDestination = backupRoot.appending(path: record.relativePath, directoryHint: .notDirectory)
                    try fileManager.createDirectory(
                        at: backupDestination.deletingLastPathComponent(),
                        withIntermediateDirectories: true,
                        attributes: [.posixPermissions: 0o700]
                    )
                    try fileManager.copyItem(at: destination, to: backupDestination)
                    let copiedBackupDigest = try sha256AndSize(of: backupDestination)
                    guard copiedBackupDigest == existingDigest else {
                        throw ProfileMigrationError.verificationFailed(relativePath: record.relativePath)
                    }
                    backups.append(ProfileMigrationBackupRecord(
                        relativePath: record.relativePath,
                        backupRelativePath: record.relativePath,
                        byteCount: existingDigest.byteCount,
                        sha256: existingDigest.sha256
                    ))
                    try fileManager.removeItem(at: destination)
                }

                try fileManager.moveItem(at: staged, to: destination)
                let committedDigest = try sha256AndSize(of: destination)
                guard committedDigest.sha256 == record.sha256 && committedDigest.byteCount == record.byteCount else {
                    throw ProfileMigrationError.verificationFailed(relativePath: record.relativePath)
                }
                committedRelativePaths.append(record.relativePath)
            }

            let formatter = ISO8601DateFormatter()
            let receipt = ProfileMigrationReceipt(
                migrationId: migrationId,
                createdAtISO8601: formatter.string(from: now),
                sourceRootPath: canonicalSource.path,
                targetRootPath: canonicalTarget.path,
                targetDataPath: targetDataRoot.path,
                backupRootPath: backupRoot.path,
                copiedEntries: stagedRecords,
                overwrittenBackups: backups,
                createdDirectories: createdDirectories,
                status: .completed
            )
            try writeReceiptAtomically(receipt, to: receiptURL(in: canonicalTarget), fileManager: fileManager)
            return receipt
        } catch {
            // Automatic best-effort cleanup if migration failed before receipt commit.
            for relativePath in committedRelativePaths {
                let targetFile = targetDataRoot.appending(path: relativePath, directoryHint: .notDirectory)
                try? fileManager.removeItem(at: targetFile)
            }
            for backup in backups {
                let backupFile = backupRoot.appending(path: backup.backupRelativePath, directoryHint: .notDirectory)
                let targetFile = targetDataRoot.appending(path: backup.relativePath, directoryHint: .notDirectory)
                try? fileManager.copyItem(at: backupFile, to: targetFile)
            }
            try? fileManager.removeItem(at: backupRoot)
            throw error
        }
    }

    /// Reverses a completed migration cleanly: removes migrated files, restores overwritten backups
    /// with SHA-256 verification, removes newly created empty directories, verifies source Electron
    /// files remain byte-for-byte intact, and records `.rolledBack` in the receipt.
    public static func rollback(
        targetMacRoot: URL,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) throws -> ProfileRollbackResult {
        guard BridgeValue.isAbsolutePath(targetMacRoot.path) else {
            throw ProfileMigrationError.invalidPath(targetMacRoot.path)
        }
        let canonicalTarget = targetMacRoot.standardizedFileURL.resolvingSymlinksInPath()
        let receiptPath = receiptURL(in: canonicalTarget)
        guard fileManager.fileExists(atPath: receiptPath.path) else {
            throw ProfileMigrationError.receiptMissing
        }
        guard var receipt = loadReceipt(in: canonicalTarget, fileManager: fileManager) else {
            throw ProfileMigrationError.receiptInvalid
        }
        guard receipt.status == .completed else {
            throw ProfileMigrationError.alreadyRolledBack
        }

        let targetDataRoot = URL(fileURLWithPath: receipt.targetDataPath, isDirectory: true)
        let backupRoot = URL(fileURLWithPath: receipt.backupRootPath, isDirectory: true)

        // Verify all required backups exist and match their recorded SHA-256 BEFORE deleting anything.
        for backup in receipt.overwrittenBackups {
            guard isSafeRelativePath(backup.relativePath), isSafeRelativePath(backup.backupRelativePath) else {
                throw ProfileMigrationError.receiptInvalid
            }
            let backupFile = backupRoot.appending(path: backup.backupRelativePath, directoryHint: .notDirectory)
            guard fileManager.fileExists(atPath: backupFile.path) else {
                throw ProfileMigrationError.backupMissing(relativePath: backup.relativePath)
            }
            let digest = try sha256AndSize(of: backupFile)
            guard digest.sha256 == backup.sha256 && digest.byteCount == backup.byteCount else {
                throw ProfileMigrationError.verificationFailed(relativePath: backup.relativePath)
            }
        }

        var removedCount = 0
        for entry in receipt.copiedEntries {
            guard isSafeRelativePath(entry.relativePath) else {
                throw ProfileMigrationError.receiptInvalid
            }
            let fileURL = targetDataRoot.appending(path: entry.relativePath, directoryHint: .notDirectory)
            if fileManager.fileExists(atPath: fileURL.path) {
                try fileManager.removeItem(at: fileURL)
                removedCount += 1
            }
        }

        var restoredCount = 0
        for backup in receipt.overwrittenBackups {
            let backupFile = backupRoot.appending(path: backup.backupRelativePath, directoryHint: .notDirectory)
            let destination = targetDataRoot.appending(path: backup.relativePath, directoryHint: .notDirectory)
            try fileManager.createDirectory(
                at: destination.deletingLastPathComponent(),
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            if fileManager.fileExists(atPath: destination.path) {
                try fileManager.removeItem(at: destination)
            }
            try fileManager.copyItem(at: backupFile, to: destination)
            let restoredDigest = try sha256AndSize(of: destination)
            guard restoredDigest.sha256 == backup.sha256 && restoredDigest.byteCount == backup.byteCount else {
                throw ProfileMigrationError.verificationFailed(relativePath: backup.relativePath)
            }
            restoredCount += 1
        }

        // Remove empty directories created by the migration, deepest first.
        let sortedDirs = receipt.createdDirectories
            .filter(isSafeRelativePath)
            .sorted { $0.split(separator: "/").count > $1.split(separator: "/").count }
        for relativeDir in sortedDirs {
            let dirURL = targetDataRoot.appending(path: relativeDir, directoryHint: .isDirectory)
            if let contents = try? fileManager.contentsOfDirectory(atPath: dirURL.path), contents.isEmpty {
                try? fileManager.removeItem(at: dirURL)
            }
        }

        try? fileManager.removeItem(at: backupRoot)

        let sourceIntegrity = verifySourceIntegrity(receipt: receipt, fileManager: fileManager)
        receipt.status = .rolledBack
        receipt.rolledBackAtISO8601 = ISO8601DateFormatter().string(from: now)
        try writeReceiptAtomically(receipt, to: receiptPath, fileManager: fileManager)

        return ProfileRollbackResult(
            migrationId: receipt.migrationId,
            removedFileCount: removedCount,
            restoredBackupCount: restoredCount,
            sourceIntegrity: sourceIntegrity,
            receipt: receipt
        )
    }

    /// Re-hashes every file listed in the receipt against the original Electron source root
    /// to verify that the source profile remained byte-for-byte untouched.
    public static func verifySourceIntegrity(
        receipt: ProfileMigrationReceipt,
        fileManager: FileManager = .default
    ) -> ProfileSourceIntegrityReport {
        let sourceRoot = URL(fileURLWithPath: receipt.sourceRootPath, isDirectory: true)
        var mismatched: [String] = []
        for entry in receipt.copiedEntries {
            guard isSafeRelativePath(entry.relativePath) else {
                mismatched.append(entry.relativePath)
                continue
            }
            let fileURL = sourceRoot.appending(path: entry.relativePath, directoryHint: .notDirectory)
            guard fileManager.fileExists(atPath: fileURL.path),
                  let digest = try? sha256AndSize(of: fileURL),
                  digest.sha256 == entry.sha256,
                  digest.byteCount == entry.byteCount else {
                mismatched.append(entry.relativePath)
                continue
            }
        }
        return ProfileSourceIntegrityReport(
            checkedFileCount: receipt.copiedEntries.count,
            intact: mismatched.isEmpty,
            mismatchedPaths: mismatched
        )
    }

    private struct FileDigest: Equatable {
        let byteCount: Int64
        let sha256: String
    }

    private static func sha256AndSize(of fileURL: URL) throws -> FileDigest {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        var totalBytes: Int64 = 0
        while true {
            guard let chunk = try handle.read(upToCount: 64 * 1024), !chunk.isEmpty else {
                break
            }
            hasher.update(data: chunk)
            totalBytes += Int64(chunk.count)
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return FileDigest(byteCount: totalBytes, sha256: digest)
    }

    private static func collectEligibleRegularFiles(
        in sourceRoot: URL,
        fileManager: FileManager
    ) throws -> [String] {
        var collected: [String] = []
        func walk(directory: URL, relativePrefix: String) throws {
            let names = try fileManager.contentsOfDirectory(atPath: directory.path).sorted()
            for name in names {
                if skippedTopLevelOrComponentNames.contains(name) { continue }
                let childURL = directory.appending(path: name)
                let attributes = try fileManager.attributesOfItem(atPath: childURL.path)
                guard let type = attributes[.type] as? FileAttributeType else { continue }
                let relative = relativePrefix.isEmpty ? name : "\(relativePrefix)/\(name)"
                switch type {
                case .typeRegular:
                    collected.append(relative)
                case .typeDirectory:
                    try walk(directory: childURL, relativePrefix: relative)
                default:
                    // Skip symlinks, sockets, pipes, and device nodes so source never escapes or breaks copy.
                    continue
                }
            }
        }
        try walk(directory: sourceRoot, relativePrefix: "")
        return collected
    }

    private static func missingRelativeDirectories(
        forRelativeFilePath relativeFilePath: String,
        under root: URL,
        fileManager: FileManager
    ) -> [String] {
        let parts = relativeFilePath.split(separator: "/").map(String.init)
        guard parts.count > 1 else { return [] }
        var missing: [String] = []
        var prefix = ""
        for part in parts.dropLast() {
            prefix = prefix.isEmpty ? part : "\(prefix)/\(part)"
            let candidate = root.appending(path: prefix, directoryHint: .isDirectory)
            if !fileManager.fileExists(atPath: candidate.path) {
                missing.append(prefix)
            }
        }
        return missing
    }

    private static func isSameOrNested(_ lhs: URL, _ rhs: URL) -> Bool {
        let leftPath = lhs.path.hasSuffix("/") ? lhs.path : lhs.path + "/"
        let rightPath = rhs.path.hasSuffix("/") ? rhs.path : rhs.path + "/"
        return leftPath == rightPath || leftPath.hasPrefix(rightPath) || rightPath.hasPrefix(leftPath)
    }

    private static func isSafeRelativePath(_ path: String) -> Bool {
        guard !path.isEmpty,
              !path.hasPrefix("/"),
              !path.contains("\\"),
              BridgeValue.isText(path, maxLength: 4096) else { return false }
        let components = path.split(separator: "/", omittingEmptySubsequences: false)
        return !components.contains { $0.isEmpty || $0 == "." || $0 == ".." }
    }

    private static func writeReceiptAtomically(
        _ receipt: ProfileMigrationReceipt,
        to url: URL,
        fileManager: FileManager
    ) throws {
        let directory = url.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(receipt)
        let temporary = directory.appending(path: ".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        guard fileManager.createFile(
            atPath: temporary.path,
            contents: data,
            attributes: [.posixPermissions: 0o600]
        ) else {
            throw ProfileMigrationError.ioFailed("Could not create temporary migration receipt.")
        }
        do {
            _ = try fileManager.replaceItemAt(url, withItemAt: temporary)
            try? fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            try? fileManager.removeItem(at: temporary)
            throw ProfileMigrationError.ioFailed("Could not commit migration receipt.")
        }
    }
}

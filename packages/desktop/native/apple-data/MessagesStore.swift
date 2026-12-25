// Orvlet Apple data helper: read-only access to the Messages database
// (~/Library/Messages/chat.db). Opened read-only with SQLite's immutable flag off and the query
// parameters bound, never interpolated. macOS lets a process open this file only with Full Disk
// Access; without it `open` fails with a permission error and nothing is read. The path is a
// parameter so tests use a fixture database (protocol-tests.swift).

import Foundation
import SQLite3

enum MessagesStoreAccess: Equatable {
    case readable
    case notPermitted
    case missing
}

final class MessagesStore {
    let path: String

    init(path: String) {
        self.path = path
    }

    static var defaultPath: String {
        (NSHomeDirectory() as NSString).appendingPathComponent("Library/Messages/chat.db")
    }

    /// Whether the database can be opened; never prompts (macOS has no prompt for this).
    func access() -> MessagesStoreAccess {
        if !FileManager.default.fileExists(atPath: path) {
            // Without Full Disk Access the folder is not listable either, so "missing" is only
            // reported when the parent folder is readable.
            let parent = (path as NSString).deletingLastPathComponent
            return (try? FileManager.default.contentsOfDirectory(atPath: parent)) == nil ? .notPermitted : .missing
        }
        let handle = FileHandle(forReadingAtPath: path)
        defer { try? handle?.close() }
        return handle == nil ? .notPermitted : .readable
    }

    private func open() throws -> OpaquePointer {
        var db: OpaquePointer?
        let uri = "file:\(path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path)?mode=ro"
        let flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX
        guard sqlite3_open_v2(uri, &db, flags, nil) == SQLITE_OK, let db else {
            if let db { sqlite3_close(db) }
            throw HelperFailure(message: "The Messages database could not be opened. Reading Messages needs Full Disk Access for Orvlet.")
        }
        sqlite3_busy_timeout(db, 2000)
        return db
    }

    private func query<T>(_ sql: String, bind: (OpaquePointer) -> Void, row: (OpaquePointer) -> T) throws -> [T] {
        let db = try open()
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            let message = String(cString: sqlite3_errmsg(db))
            throw HelperFailure(message: "The Messages database could not be read: \(message)")
        }
        defer { sqlite3_finalize(statement) }
        bind(statement)
        var rows: [T] = []
        while true {
            let step = sqlite3_step(statement)
            if step == SQLITE_ROW {
                rows.append(row(statement))
            } else if step == SQLITE_DONE {
                break
            } else {
                throw HelperFailure(message: "The Messages database could not be read: \(String(cString: sqlite3_errmsg(db)))")
            }
        }
        return rows
    }

    private static func text(_ statement: OpaquePointer, _ column: Int32) -> String {
        guard let pointer = sqlite3_column_text(statement, column) else { return "" }
        return String(cString: pointer)
    }

    private static func attributedBody(_ statement: OpaquePointer, _ column: Int32) -> String? {
        guard sqlite3_column_type(statement, column) == SQLITE_BLOB,
              let bytes = sqlite3_column_blob(statement, column) else { return nil }
        let length = Int(sqlite3_column_bytes(statement, column))
        guard length > 0, length <= MessagesAttributedBodyDecoder.maximumArchiveBytes else { return nil }
        return MessagesAttributedBodyDecoder.decode(Data(bytes: bytes, count: length))
    }

    func chats(limit: Int) throws -> [ChatRecord] {
        try query(messagesChatsSQL, bind: { sqlite3_bind_int64($0, 1, Int64(limit)) }) { statement in
            let participants = MessagesStore.text(statement, 2)
            return ChatRecord(
                id: sqlite3_column_int64(statement, 0),
                name: MessagesStore.text(statement, 1),
                participants: participants.isEmpty ? [] : participants.components(separatedBy: ", "),
                lastMessageAt: sqlite3_column_type(statement, 3) == SQLITE_NULL ? nil : messagesDate(sqlite3_column_int64(statement, 3))
            )
        }
    }

    func messages(chatId: Int64, limit: Int) throws -> [ChatMessageRecord] {
        try query(messagesInChatSQL, bind: { statement in
            sqlite3_bind_int64(statement, 1, chatId)
            sqlite3_bind_int64(statement, 2, Int64(limit))
        }) { statement in
            let storedText = MessagesStore.text(statement, 3)
            let text = storedText.isEmpty ? (MessagesStore.attributedBody(statement, 4) ?? "") : storedText
            return ChatMessageRecord(
                fromMe: sqlite3_column_int64(statement, 0) != 0,
                sender: MessagesStore.text(statement, 1),
                date: messagesDate(sqlite3_column_int64(statement, 2)),
                text: text.isEmpty ? "(no text: an attachment, reaction or formatted message)" : String(text.prefix(maximumBodyCharacters))
            )
        }
    }
}

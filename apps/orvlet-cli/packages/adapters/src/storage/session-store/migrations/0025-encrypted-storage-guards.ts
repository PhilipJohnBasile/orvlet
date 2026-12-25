// Frozen once released: this SQL text is the checksum input of migration
// "0025_encrypted_storage_guards" (specs/encrypted-storage.md, "Posture and guards").
//
// Adds only triggers: while the storage guard in local_setting says `encrypted`, an insert or update
// that would store a plaintext content value is aborted, so no writer (a stale view, an older build,
// the plain CLI) can put plaintext into an encrypted store. Titles follow their own guard key.
export const ENCRYPTED_STORAGE_GUARDS_MIGRATION_SQL = `
create trigger if not exists message_data_sealed_insert before insert on message
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists message_data_sealed_update before update of data on message
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists part_data_sealed_insert before insert on part
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists part_data_sealed_update before update of data on part
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_entry_data_sealed_insert before insert on session_entry
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_entry_data_sealed_update before update of data on session_entry
when new.data not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_text_sealed_insert before insert on input_history
when new.text not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_text_sealed_update before update of text on input_history
when new.text not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_attachments_sealed_insert before insert on input_history
when new.attachments is not null and new.attachments not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_attachments_sealed_update before update of attachments on input_history
when new.attachments is not null and new.attachments not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_input_payload_sealed_insert before insert on session_input
when new.payload not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_input_payload_sealed_update before update of payload on session_input
when new.payload not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists todo_content_sealed_insert before insert on todo
when new.content not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists todo_content_sealed_update before update of content on todo
when new.content not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_title_sealed_insert before insert on session
when new.title <> '' and new.title not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'titles' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_title_sealed_update before update of title on session
when new.title <> '' and new.title not like 'orvenc1:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'titles' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;
`;

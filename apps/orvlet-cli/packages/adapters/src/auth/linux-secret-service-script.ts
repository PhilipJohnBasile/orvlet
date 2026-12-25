// libsecret runs off the Node event loop. This is source, never interpolated with secret values.
// API: https://gnome.pages.gitlab.gnome.org/libsecret/type_func.Item.create_sync.html
export const LINUX_SECRET_SERVICE_SCRIPT = String.raw`
import sys, json, os, stat, fcntl, time, base64

def main():
    request = json.loads(sys.stdin.buffer.read(16385))
    operation = request['operation']
    if operation not in ('read', 'create'):
        raise RuntimeError('request')
    attributes = {'service': request['service'], 'account': request['account']}
    if any(not isinstance(v, str) or not v or len(v) > 256 or '\x00' in v for v in attributes.values()):
        raise RuntimeError('request')
    import gi
    gi.require_version('Secret', '1')
    from gi.repository import Secret
    schema = Secret.Schema.new('com.orvlet.service.CredentialKey', Secret.SchemaFlags.NONE,
        {'service': Secret.SchemaAttributeType.STRING, 'account': Secret.SchemaAttributeType.STRING})
    service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION, None)
    collection = Secret.Collection.for_alias_sync(service, Secret.COLLECTION_DEFAULT, Secret.CollectionFlags.NONE, None)
    if collection is None:
        return {'error': 'collection-unavailable'}
    if collection.get_locked():
        return {'error': 'locked'}

    def lookup():
        # ALL detects ambiguous duplicates. Never request UNLOCK or replace a locked item.
        items = service.search_sync(schema, attributes, Secret.SearchFlags.ALL | Secret.SearchFlags.LOAD_SECRETS, None)
        if len(items) > 1:
            raise RuntimeError('ambiguous')
        if not items:
            return None
        if items[0].get_locked():
            raise RuntimeError('locked')
        value = items[0].get_secret()
        text = value.get_text() if value is not None else None
        if not text:
            raise RuntimeError('unreadable')
        return text

    if operation == 'read':
        value = lookup()
        return {'state': 'missing'} if value is None else {'state': 'present', 'value': value}
    secret = request['secret']
    if not isinstance(secret, str) or len(base64.b64decode(secret, validate=True)) != 32:
        raise RuntimeError('request')
    # This inode is permanent. flock releases on child exit, including timeout/crash.
    # No stale-PID deletion and no unlink/recreate race can split the lock domain.
    directory = request['runtimeDirectory']
    directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory_fd)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
            raise RuntimeError('runtime-directory')
        fd = os.open('orvlet-service-credential-key.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) & 0o077:
                raise RuntimeError('lock-file')
            deadline = time.monotonic() + 10
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise RuntimeError('busy')
                    time.sleep(0.02)
            if lookup() is None:
                if collection.get_locked():
                    return {'error': 'locked'}
                value = Secret.Value.new(secret, -1, 'text/plain')
                # NONE never overwrites even a non-cooperating writer's racing item.
                Secret.Item.create_sync(collection, schema, attributes, 'Orvlet service credential key', value, Secret.ItemCreateFlags.NONE, None)
                if lookup() is None:
                    raise RuntimeError('create-failed')
            return {'state': 'present'}
        finally:
            os.close(fd)
    finally:
        os.close(directory_fd)

try:
    result = main()
except Exception:
    # Native error strings may contain attributes or secrets; never copy them to a pipe or log.
    result = {'error': 'unavailable'}
sys.stdout.write(json.dumps(result))
sys.exit(1 if 'error' in result else 0)
`;

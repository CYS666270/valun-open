"""The operating system's keychain for a profile's secrets (Wave 32, Boardy #5; WIRE-SPEC section 5). Standard library only.

A profile marked "secret_storage": "os_keychain" keeps no plaintext secret in its JSON file: the agent's signing key
and agent token (and the key of an enrollment or join whose answer is awaited) are in the keychain, under the names its
*_ref fields give (profile:<profile>:signing_key, profile:<profile>:agent_token, ...); client.FileStore reads them back
into memory when it loads the profile (hydrate) and puts them there when it saves it (seal), and never writes them to
the file. A profile without the mark keeps them in the file, private as before (0600, or an owner-only DACL): that is
"file_0600", which doctor reports as such.

VALUN_KEYCHAIN chooses (default auto):
  off   never: secrets stay in the private profile file.
  on    always: a profile that has no keychain to go to is refused (KeychainError), never written in plaintext.
  auto  the keychain where there is one that keeps this VALUN_HOME's secrets apart from every other's:
          Windows  Win32 DPAPI (CryptProtectData, the user's own key, CRYPTPROTECT_UI_FORBIDDEN): one blob per secret
                   in <home>/keychain/<name>.dpapi, a private file (home.private_sddl) of the profile's own home, so a
                   test's or a second VALUN_HOME's secrets never mix with %APPDATA%\\valun's.
          macOS    /usr/bin/security, the login keychain (service io.valun.cli, account the secret's name), for the
                   default home only: the login keychain is one for every VALUN_HOME.
          Linux    secret-tool (libsecret), where the binary is installed and DBUS_SESSION_BUS_ADDRESS is set, for the
                   default home only, as on macOS.
        and the private profile file otherwise (file_0600).
With VALUN_KEYCHAIN=on, macOS and Linux use their keychain for any VALUN_HOME, each name followed by @<16 hex of the
home's path>. No secret is ever passed on a command line: `security -i` and `secret-tool store` read it from standard
input.
"""
import base64
import contextlib
import hashlib
import os
import re
import shutil
import subprocess
import sys

ENV = 'VALUN_KEYCHAIN'
MODES = ('auto', 'on', 'off')
SERVICE = 'io.valun.cli'
OS_KEYCHAIN = 'os_keychain'
FILE_0600 = 'file_0600'
STORAGE_KEY = 'secret_storage'
REV_KEY = 'keychain_rev'
# Where each secret is in a profile's state, the name it has in the keychain, and the field that names it on disk: the
# two top-level secrets keep their *_ref beside them; a nested one keeps secret_ref in its own record.
SLOTS = ((('secret',), 'signing_key', 'signing_key_ref'),
         (('agent_token',), 'agent_token', 'agent_token_ref'),
         (('pending_enrollment', 'secret'), 'pending_signing_key', 'secret_ref'),
         (('join_key', 'secret'), 'join_signing_key', 'secret_ref'))
OWNER_TOKEN_SLOT = 'owner_token'
OWNER_TOKEN_REF = 'owner_token_ref'
TIMEOUT_S = 15
_REF_RE = re.compile(r'profile:[a-z0-9][a-z0-9_-]{0,31}:[a-z_]{1,40}')
_SECRET_RE = re.compile(r'[A-Za-z0-9_.+/=-]{1,512}')        # hex keys and the server's tokens; nothing that needs quoting
_CACHE = {}                                                 # (backend id, account) -> (rev, value), this process's reads


class KeychainError(OSError):
    """The keychain could not keep or give back a secret (an OSError, so every write that fails says so the same way)."""


def mode():
    """VALUN_KEYCHAIN as one of MODES (auto when unset or empty). KeychainError for any other value."""
    v = (os.environ.get(ENV) or 'auto').strip().lower()
    if v not in MODES:
        raise KeychainError(f'{ENV} must be auto, on or off, not {v[:20]!r}')
    return v


def ref_of(profile, slot):
    """The name a profile's secret has in the keychain: profile:<profile>:<slot>."""
    return f'profile:{profile}:{slot}'


def profile_name(path):
    """The profile a profile file is: its file name without .json."""
    base = os.path.basename(os.fspath(path))
    return base[:-5] if base.endswith('.json') else base


def home_of(path):
    """The valun home a profile file belongs to: the folder above its profiles folder (<home>/profiles/<name>.json), else
    the folder it is in."""
    folder = os.path.dirname(os.path.abspath(os.fspath(path)))
    return os.path.dirname(folder) if os.path.basename(folder) == 'profiles' else folder


def _default_home():
    from . import home
    return os.path.abspath(home.default_home_dir())


def _home_tag(home_folder):
    return hashlib.sha256(os.path.normcase(os.path.abspath(home_folder)).encode('utf-8', 'surrogatepass')).hexdigest()[:16]


def _safe_name(account):
    """A keychain name as a file name: every character but letters, digits, _ and - written as a dot (a profile name
    and a slot never hold a dot, so two names never meet)."""
    return re.sub(r'[^A-Za-z0-9_-]', '.', account)


def _check_secret(value):
    if not (isinstance(value, str) and _SECRET_RE.fullmatch(value)):
        raise KeychainError('a secret kept in the keychain is 1 to 512 characters of A-Z, a-z, 0-9 and _ . + / = -')


# ---------------- Windows: DPAPI ----------------
def _dpapi():
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [('cbData', wintypes.DWORD), ('pbData', ctypes.POINTER(ctypes.c_char))]
    c = ctypes.WinDLL('crypt32', use_last_error=True)
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    pb = ctypes.POINTER(Blob)
    c.CryptProtectData.argtypes = (pb, wintypes.LPCWSTR, pb, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, pb)
    c.CryptProtectData.restype = wintypes.BOOL
    c.CryptUnprotectData.argtypes = (pb, ctypes.POINTER(wintypes.LPWSTR), pb, ctypes.c_void_p, ctypes.c_void_p,
                                     wintypes.DWORD, pb)
    c.CryptUnprotectData.restype = wintypes.BOOL
    k.LocalFree.argtypes = (ctypes.c_void_p,)
    k.LocalFree.restype = ctypes.c_void_p
    return ctypes, Blob, c, k


CRYPTPROTECT_UI_FORBIDDEN = 0x1


def _blob_in(ctypes, Blob, data):
    buf = ctypes.create_string_buffer(data, len(data))
    return Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf


def dpapi_protect(data, entropy=b''):
    """CryptProtectData(data) for this Windows user (no UI): the blob."""
    ctypes, Blob, c, k = _dpapi()
    blob, keep = _blob_in(ctypes, Blob, data)
    ent, keep2 = _blob_in(ctypes, Blob, entropy)
    out = Blob()
    if not c.CryptProtectData(ctypes.byref(blob), 'valun', ctypes.byref(ent) if entropy else None, None, None,
                              CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out)):
        raise KeychainError(f'Windows DPAPI could not protect the secret (error {ctypes.get_last_error()})')
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        k.LocalFree(out.pbData)


def dpapi_unprotect(blob_bytes, entropy=b''):
    """CryptUnprotectData(blob) for this Windows user (no UI): the data."""
    ctypes, Blob, c, k = _dpapi()
    blob, keep = _blob_in(ctypes, Blob, blob_bytes)
    ent, keep2 = _blob_in(ctypes, Blob, entropy)
    out = Blob()
    if not c.CryptUnprotectData(ctypes.byref(blob), None, ctypes.byref(ent) if entropy else None, None, None,
                                CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out)):
        raise KeychainError(f'Windows DPAPI could not read the secret back (error {ctypes.get_last_error()}): it was '
                            'protected for another Windows user, or on another computer')
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        k.LocalFree(out.pbData)


class DpapiBackend:
    """Secrets as DPAPI blobs in <home>/keychain/<name>.dpapi (private files; the entropy names the secret, so a blob
    copied under another name does not open)."""
    name = 'windows_dpapi'
    scoped = True

    def __init__(self, home_folder):
        self.home = os.path.abspath(home_folder)
        self.folder = os.path.join(self.home, 'keychain')
        self.id = f'dpapi:{os.path.normcase(self.home)}'

    def account(self, ref):
        return ref

    def where(self, ref):
        return os.path.join(self.folder, _safe_name(ref) + '.dpapi')

    @staticmethod
    def _entropy(ref):
        return f'valun-keychain/1\n{ref}'.encode('utf-8')

    def set(self, ref, value):
        from . import home
        _check_secret(value)
        blob = dpapi_protect(value.encode('utf-8'), self._entropy(ref))
        home.private_folder(self.folder)
        path = self.where(ref)
        tmp = f'{path}.{os.getpid()}.{os.urandom(4).hex()}.tmp'
        fd = home.open_new_private(tmp)
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(blob)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise

    def get(self, ref):
        try:
            with open(self.where(ref), 'rb') as f:
                blob = f.read()
        except FileNotFoundError:
            return None
        return dpapi_unprotect(blob, self._entropy(ref)).decode('utf-8')

    def delete(self, ref):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(self.where(ref))

    def probe(self):
        return dpapi_unprotect(dpapi_protect(b'probe', b'p'), b'p') == b'probe'


# ---------------- macOS: /usr/bin/security ----------------
SECURITY = '/usr/bin/security'


class MacBackend:
    name = 'macos_keychain'
    scoped = False

    def __init__(self, home_folder, tagged):
        self.tag = _home_tag(home_folder) if tagged else None
        self.id = f'macos:{self.tag}'

    def account(self, ref):
        return ref if self.tag is None else f'{ref}@{self.tag}'

    def where(self, ref):
        return f'login keychain, service {SERVICE}, account {self.account(ref)}'

    def set(self, ref, value):
        _check_secret(value)
        # -i: the command is read from standard input, so the secret is never on a command line (ps shows those)
        line = f'add-generic-password -U -s {SERVICE} -a {self.account(ref)} -w {value}\n'
        r = subprocess.run([SECURITY, '-i'], input=line, capture_output=True, text=True, timeout=TIMEOUT_S)
        if r.returncode != 0 or 'error' in (r.stderr or '').lower():
            raise KeychainError(f'the macOS keychain did not keep the secret ({(r.stderr or "").strip()[:200] or r.returncode})')

    def get(self, ref):
        r = subprocess.run([SECURITY, 'find-generic-password', '-s', SERVICE, '-a', self.account(ref), '-w'],
                           capture_output=True, text=True, timeout=TIMEOUT_S)
        if r.returncode == 44:              # errSecItemNotFound
            return None
        if r.returncode != 0:
            raise KeychainError(f'the macOS keychain did not give the secret back ({(r.stderr or "").strip()[:200]})')
        return r.stdout.rstrip('\n')

    def delete(self, ref):
        subprocess.run([SECURITY, 'delete-generic-password', '-s', SERVICE, '-a', self.account(ref)],
                       capture_output=True, text=True, timeout=TIMEOUT_S)

    def probe(self):
        return os.path.exists(SECURITY)


# ---------------- Linux: secret-tool (libsecret) ----------------
class SecretToolBackend:
    name = 'secret_tool'
    scoped = False

    def __init__(self, home_folder, tagged, binary):
        self.tag = _home_tag(home_folder) if tagged else None
        self.binary = binary
        self.id = f'secret-tool:{self.tag}'

    def account(self, ref):
        return ref if self.tag is None else f'{ref}@{self.tag}'

    def where(self, ref):
        return f'the Secret Service (secret-tool), service {SERVICE}, account {self.account(ref)}'

    def set(self, ref, value):
        _check_secret(value)
        r = subprocess.run([self.binary, 'store', '--label', f'Valun {self.account(ref)}', 'service', SERVICE,
                            'account', self.account(ref)], input=value, capture_output=True, text=True,
                           timeout=TIMEOUT_S)
        if r.returncode != 0:
            raise KeychainError(f'secret-tool did not keep the secret ({(r.stderr or "").strip()[:200] or r.returncode})')

    def get(self, ref):
        r = subprocess.run([self.binary, 'lookup', 'service', SERVICE, 'account', self.account(ref)],
                           capture_output=True, text=True, timeout=TIMEOUT_S)
        if r.returncode != 0 or not r.stdout:
            return None
        return r.stdout.rstrip('\n')

    def delete(self, ref):
        subprocess.run([self.binary, 'clear', 'service', SERVICE, 'account', self.account(ref)],
                       capture_output=True, text=True, timeout=TIMEOUT_S)

    def probe(self):
        return True


def backend_for(home_folder, required=False):
    """The keychain the profiles of `home_folder` use under VALUN_KEYCHAIN, or None for the private profile file.
    required: as if VALUN_KEYCHAIN were on (a profile marked os_keychain is read from it whatever the mode says).
    KeychainError when it is on (or required) and there is none."""
    m = 'on' if required else mode()
    if m == 'off':
        return None
    default = os.path.normcase(os.path.abspath(home_folder)) == os.path.normcase(_default_home())
    found, why = None, 'this system has no keychain valun can use'
    if os.name == 'nt':
        found = DpapiBackend(home_folder)
    elif sys.platform == 'darwin':
        if os.path.exists(SECURITY):
            found = MacBackend(home_folder, tagged=not default)
        else:
            why = f'{SECURITY} is missing'
    else:
        binary = shutil.which('secret-tool')
        if binary and os.environ.get('DBUS_SESSION_BUS_ADDRESS'):
            found = SecretToolBackend(home_folder, tagged=not default, binary=binary)
        else:
            why = ('secret-tool (libsecret-tools) is not installed' if not binary else
                   'DBUS_SESSION_BUS_ADDRESS is not set (no desktop session)')
    if found is not None and m == 'auto' and not found.scoped and not default:
        found, why = None, 'VALUN_HOME names a folder of its own, and this keychain is one for every folder'
    if found is None and m == 'on':
        raise KeychainError(f'{ENV}=on, but {why}: set {ENV}=auto or off to keep secrets in the private profile file')
    return found


def storage_of(state):
    """'os_keychain' or 'file_0600': where a profile's secrets are."""
    return OS_KEYCHAIN if isinstance(state, dict) and state.get(STORAGE_KEY) == OS_KEYCHAIN else FILE_0600


def _get_path(state, path):
    v = state
    for k in path:
        if not isinstance(v, dict):
            return None
        v = v.get(k)
    return v


def _ref_for(state, path, slot, field, profile):
    parent = state if len(path) == 1 else _get_path(state, path[:-1])
    have = parent.get(field) if isinstance(parent, dict) else None
    return have if isinstance(have, str) and _REF_RE.fullmatch(have) else ref_of(profile, slot)


def hydrate(state, path):
    """The state a keychain profile's file holds, with its secrets read back from the keychain (in place). Returns None,
    or the reason a secret could not be read (it is then left out: the profile signs nothing until it can be read)."""
    if storage_of(state) != OS_KEYCHAIN:
        return None
    problems = []
    backend = None
    for spath, slot, field in SLOTS:
        parent = state if len(spath) == 1 else _get_path(state, spath[:-1])
        if not isinstance(parent, dict):
            continue
        ref = parent.get(field)
        if parent.get(spath[-1]) is not None or not (isinstance(ref, str) and _REF_RE.fullmatch(ref)):
            continue
        try:
            backend = backend or backend_for(home_of(path), required=True)
            key = (backend.id, backend.account(ref))
            rev = state.get(REV_KEY)
            hit = _CACHE.get(key)
            if hit is not None and hit[0] == rev and rev is not None:
                value = hit[1]
            else:
                value = backend.get(ref)
                if value is not None:
                    _CACHE[key] = (rev, value)
        except (KeychainError, OSError, subprocess.SubprocessError, UnicodeDecodeError, ValueError) as e:
            problems.append(f'{ref}: {e}')
            continue
        if value is None:
            problems.append(f'{ref}: not in the keychain')
            continue
        parent[spath[-1]] = value
        if len(spath) > 1:
            parent.pop(field, None)
    return '; '.join(problems) or None


def seal(state, path):
    """What a profile's file holds of `state` (a new dict; `state` is left as it is): for a keychain profile every
    secret is put in the keychain first (KeychainError when that fails: nothing is written then) and left out, its name
    in its *_ref field; any other profile as it is."""
    if storage_of(state) != OS_KEYCHAIN:
        return state
    disk = dict(state)
    profile = profile_name(path)
    backend = None
    wrote = False
    for spath, slot, field in SLOTS:
        if len(spath) == 1:
            parent_disk, parent_mem = disk, state
        else:
            parent_mem = _get_path(state, spath[:-1])
            if not isinstance(parent_mem, dict):
                continue
            parent_disk = disk[spath[0]] = dict(parent_mem)
        value = parent_mem.get(spath[-1])
        if value is None:
            continue
        ref = _ref_for(state, spath, slot, field, profile)
        backend = backend or backend_for(home_of(path), required=True)
        key = (backend.id, backend.account(ref))
        hit = _CACHE.get(key)
        if hit is None or hit[1] != value:
            backend.set(ref, value)
            wrote = True
        parent_disk.pop(spath[-1], None)
        parent_disk[field] = ref
    if wrote:
        disk[REV_KEY] = os.urandom(8).hex()
        state[REV_KEY] = disk[REV_KEY]
    for spath, slot, field in SLOTS:             # this process now knows what the keychain holds at this revision
        parent = _get_path(disk, spath[:-1]) if len(spath) > 1 else disk
        ref = parent.get(field) if isinstance(parent, dict) else None
        value = _get_path(state, spath)
        if backend is not None and isinstance(ref, str) and isinstance(value, str):
            _CACHE[(backend.id, backend.account(ref))] = (disk.get(REV_KEY), value)
    return disk


def adopt(state, path, required=False):
    """Mark a profile that holds no secret yet as one whose secrets go to the keychain, when VALUN_KEYCHAIN chooses one
    (backend_for; required: as on). Returns the backend's name, or None (the private file: nothing marked)."""
    backend = backend_for(home_of(path), required=required)
    if backend is None:
        return None
    if not required:
        try:                            # auto: a keychain that does not work now is no keychain (the private file)
            if not backend.probe():
                return None
        except Exception:  # noqa: BLE001 - any failure of the probe
            return None
    profile = profile_name(path)
    state[STORAGE_KEY] = OS_KEYCHAIN
    state['signing_key_ref'] = ref_of(profile, 'signing_key')
    state['agent_token_ref'] = ref_of(profile, 'agent_token')
    return backend.name


def release(state):
    """Turn a keychain profile back into one whose file holds its secrets (in place; the secrets must be in memory):
    the next save writes them to the private file. Returns the refs the keychain held, for forget()."""
    refs = []
    for spath, slot, field in SLOTS:
        parent = state if len(spath) == 1 else _get_path(state, spath[:-1])
        if isinstance(parent, dict) and isinstance(parent.get(field), str):
            refs.append(parent[field])
            if len(spath) > 1:
                parent.pop(field, None)
    for k in (STORAGE_KEY, 'signing_key_ref', 'agent_token_ref', REV_KEY):
        state.pop(k, None)
    return refs


def forget(path, refs):
    """Remove these names from the keychain of the profile at `path` (best effort)."""
    try:
        backend = backend_for(home_of(path), required=True)
    except KeychainError:
        return
    for ref in refs:
        with contextlib.suppress(Exception):
            backend.delete(ref)
            _CACHE.pop((backend.id, backend.account(ref)), None)


def put_owner_token(path, token):
    """Keep an owner token in the keychain of the profile at `path` (VALUN_KEYCHAIN must allow one: required). Returns
    its name (profile:<profile>:owner_token)."""
    backend = backend_for(home_of(path), required=True)
    ref = ref_of(profile_name(path), OWNER_TOKEN_SLOT)
    backend.set(ref, token)
    return ref


def get_owner_token(path, ref):
    """The owner token kept under `ref`, or None."""
    if not (isinstance(ref, str) and _REF_RE.fullmatch(ref)):
        return None
    return backend_for(home_of(path), required=True).get(ref)


def status(state, path):
    """What `valun key status` and doctor say of a profile's secrets: {secret_storage, backend, mode, refs, where}."""
    out = {'secret_storage': storage_of(state), 'mode': None, 'backend': None, 'refs': {}, 'where': None,
           'problem': None}
    try:
        out['mode'] = mode()
    except KeychainError as e:
        out['problem'] = str(e)
    try:
        b = backend_for(home_of(path), required=out['secret_storage'] == OS_KEYCHAIN) if out['problem'] is None else None
    except KeychainError as e:
        b, out['problem'] = None, str(e)
    if b is not None:
        out['backend'] = b.name
    for spath, slot, field in SLOTS:
        parent = state if len(spath) == 1 else _get_path(state, spath[:-1])
        if isinstance(parent, dict) and isinstance(parent.get(field), str):
            out['refs'][slot] = parent[field]
            if b is not None and out['where'] is None:
                out['where'] = b.where(parent[field])
    if isinstance(state, dict) and isinstance(state.get(OWNER_TOKEN_REF), str):
        out['refs'][OWNER_TOKEN_SLOT] = state[OWNER_TOKEN_REF]
    return out


def b64(data):
    """Base64 of bytes (for a JS client that reads the same DPAPI blobs; tests)."""
    return base64.b64encode(data).decode('ascii')

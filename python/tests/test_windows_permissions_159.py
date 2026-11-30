"""Windows permission edge cases of fix inbox #159, each checked on this machine's own files where Windows lets a test
make them (a temporary folder only), else with Windows' answers stood in:

- an entry for an account this machine cannot name (a deleted account's, or another machine's in a folder restored
  from a backup): icacls refuses any command that names its SID, with or without its *, and then changes nothing, so
  the fix doctor printed failed whole; now `icacls /reset` drops it first;
- a profiles folder that lets others in, with a private profile in it: doctor no longer read that folder;
- FAT32 and exFAT, which keep no permissions: doctor printed an icacls fix and promised that the next save makes the
  profile owner-only, neither of which holds there;
- a stdout that cannot write a path's characters (cp1252, as Windows gives a pipe): doctor printed its icacls and
  takeown commands with \\u escapes in the path, which name no file.
Test data only."""
import contextlib
import io
import json
import os
import re
import string
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import home  # noqa: E402
import test_home_acl as acl  # noqa: E402

WINDOWS = unittest.skipUnless(os.name == 'nt', 'Windows permissions')
USERS = acl.USERS
FOREIGN = 'S-1-5-21-1111111111-2222222222-3333333333-4242'      # a domain this machine does not know
PROFILE = {'server': 'https://valun.example', 'participant_id': 'vp_0a0a0a0a0a0a', 'secret': 'ab' * 32,
           'agent_token': 'vpa_TEST-ONLY', 'network': 'valun-testnet-1', 'approvals': 'none'}


def deleted_account():
    """A SID of this machine's own domain that names no account: as an account deleted since it was granted."""
    return home._user_sid().rsplit('-', 1)[0] + '-1000999'


def commands(out):
    """The commands between backquotes in doctor's FIX lines."""
    return [c for line in out.splitlines() if line.strip().startswith('FIX') for c in re.findall(r'`([^`]+)`', line)]


def save_profile(path):
    """A profile as valun saves one: owner-only, nothing inherited (FileStore, through open_new_private)."""
    store = vc.FileStore(path)
    store.state.update(PROFILE)
    store.save()
    return path


def write_as_0_7_1(path):
    """A profile as 0.7.1 wrote one on Windows: os.open's 0o600 is ignored there, so it takes its folder's permissions."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(PROFILE, f)
    return path


def grant_users(folder, inherit=True):
    """BUILTIN\\Users let in by an entry of `folder`'s own (and of what is made in it, with `inherit`)."""
    subprocess.run(['icacls', folder, '/grant', f'*{USERS}:' + ('(OI)(CI)M' if inherit else 'M')],
                   capture_output=True, check=True)


def reset(folder):
    """`folder` and what is in it back to what their folders give them, so that they can be removed."""
    subprocess.run(['icacls', folder, '/reset', '/t', '/c', '/q'], capture_output=True)


class Base(acl.Base):
    def run_fixes(self, shell, out):
        """Each icacls command doctor's FIX lines print, run as printed in `shell`, in order."""
        found = [c for c in commands(out) if c.startswith('icacls')]
        self.assertTrue(found, out)
        for c in found:
            r = acl.run_as_typed(shell, c)
            self.assertEqual(r.returncode, 0, (shell, c, r.stdout.decode('cp1252', 'replace'),
                                               r.stderr.decode('cp1252', 'replace')))

    def still_mine(self, folder):
        """This user can still list the folder and save a profile in it."""
        os.listdir(folder)
        os.unlink(save_profile(os.path.join(folder, 'saved.json')))


@WINDOWS
class AnEntryForAnAccountThisMachineCannotName(Base):
    """icacls looks up every SID a command names, its * notwithstanding, and refuses the whole command with error 1332
    ("No mapping between account names and security IDs was done") where that SID names no account here: the /remove:g
    that doctor added for each entry of a folder's or a profile's own (windows-acl WIN3) then left every entry as it
    was, those of accounts that do exist too, and doctor printed the same fix again. Now such an entry is dropped by
    `icacls /reset` first, which names no SID, and the grants follow."""

    def folder_with(self, *sids):
        """The profiles folder, its own permissions letting in each of `sids` too (nothing inherited)."""
        folder = os.path.dirname(home.profile_path('s'))
        me = home._user_sid()
        acl.set_dacl(folder, f'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{me})'
                     + ''.join(f'(A;OICI;0x1301bf;;;{sid})' for sid in sids))
        self.addCleanup(acl.set_dacl, folder, home.private_sddl(me, folder=True))
        return folder

    def test_icacls_refuses_a_command_that_names_such_a_sid_and_changes_nothing(self):
        # the premise, on this machine's own icacls: what 0.8.10 printed for such a folder fails whole
        orphan = deleted_account()
        self.assertIsNone(home.account_name(orphan))
        folder = self.folder_with(orphan, USERS)
        before = home._sddl_of(folder)
        for removal in ([f'*{orphan}'], [orphan], [f'*{USERS}', f'*{orphan}']):
            r = subprocess.run(['icacls', folder, '/remove:g', *removal], capture_output=True)
            self.assertNotEqual(r.returncode, 0, removal)
            self.assertEqual(home._sddl_of(folder), before, f'{removal}: nothing was changed, BUILTIN\\Users neither')

    def test_the_folder_fix_resets_first_and_runs_in_every_shell(self):
        me = home._user_sid()
        for orphan in (deleted_account(), FOREIGN):
            for shell in acl.shells():
                with self.subTest(orphan=orphan, shell=shell):
                    folder = self.folder_with(orphan, USERS)
                    rc, out = self.doctor('--profile', 's')
                    self.assertIn(f'FIX   No profile file yet, and its folder {folder} also lets in {orphan}, '
                                  f'BUILTIN\\Users ({USERS}), whom its own permissions let in', out)
                    self.assertIn(f'Fix: `icacls "{folder}" /reset`, then `icacls "{folder}" /inheritance:r /grant:r '
                                  f'"*{me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`.', out)
                    self.assertNotIn('/remove:g', out, 'no command names a SID icacls cannot look up')
                    self.run_fixes(shell, out)
                    self.assertEqual(home.others_with_access(folder), [], home._sddl_of(folder))
                    self.assertNotIn(orphan, home._sddl_of(folder))
                    rc, out = self.doctor('--profile', 's')
                    self.assertIn(f'ok    Profile file permissions: no profile file yet (its folder {folder} lets in '
                                  'only you, SYSTEM and Administrators)', out)
                    self.still_mine(folder)

    def test_the_profile_fix_resets_first_and_keeps_the_profile(self):
        orphan = deleted_account()
        path = save_profile(home.profile_path('s'))
        me = home._user_sid()
        for shell in acl.shells():
            with self.subTest(shell=shell):
                acl.set_dacl(path, f'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{me})(A;;0x1201bf;;;{orphan})')
                self.assertEqual(home.others_with_access(path), [orphan])
                rc, out = self.doctor('--profile', 's')
                self.assertIn(f"FIX   {path} can also be opened by {orphan}, whom its own permissions let in, so your "
                              f'agent\'s key in it is not private. Fix: `icacls "{path}" /reset`, then `icacls "{path}" '
                              f'/inheritance:r /grant:r *{me}:F *S-1-5-18:F *S-1-5-32-544:F` (valun also writes the '
                              'profile owner-only the next time it saves it).', out)
                self.run_fixes(shell, out)
                self.assertEqual(home.others_with_access(path), [], home._sddl_of(path))
                rc, out = self.doctor('--profile', 's')
                self.assertIn('ok    Profile file permissions: private', out)
                with open(path, encoding='utf-8') as f:
                    self.assertEqual(json.load(f)['participant_id'], PROFILE['participant_id'], 'intact')

    def test_accounts_this_machine_names_keep_the_one_command(self):
        # a fix that names only SIDs icacls can look up is the one command it was (windows-acl WIN3)
        folder = os.path.dirname(home.profile_path('s'))
        a = {'state': 'ok', 'others': [(USERS, False)], 'owner': None, 'own': [USERS], 'inherited': []}
        self.assertEqual(home._unnamed(a), [])
        self.assertEqual(home.folder_fix(folder, a),
                         f'`icacls "{folder}" /inheritance:r /grant:r "*{home._user_sid()}:(OI)(CI)F" '
                         f'"*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /remove:g "*{USERS}"`')
        a = dict(a, own=[USERS, FOREIGN], others=[(USERS, False), (FOREIGN, False)])
        self.assertEqual(home._unnamed(a), [FOREIGN])
        path = os.path.join(folder, 's.json')
        self.assertEqual(home.file_fix(path, a), f'`icacls "{path}" /reset`, then `icacls "{path}" /inheritance:r '
                                                 f'/grant:r *{home._user_sid()}:F *S-1-5-18:F *S-1-5-32-544:F`')


@WINDOWS
class AProfilesFolderThatLetsOthersIn(Base):
    """doctor read the profiles folder only while no profile was in it, and with a profile there only through what the
    profile inherited from it. A profile valun saved is owner-only and inherits nothing, so a folder that let others
    in went unnamed once the first save was done: they could still replace or delete the profile, and read one the
    JavaScript client's FileStore writes there (Node ignores a file's mode on Windows, so it takes the folder's
    permissions)."""

    @contextlib.contextmanager
    def shared_home(self, inherited):
        """A VALUN_HOME whose profiles folder lets BUILTIN\\Users in: through its own entry, or what it inherits from
        VALUN_HOME (`inherited`). Yields the profiles folder."""
        with tempfile.TemporaryDirectory() as tmp:
            vhome = os.path.join(tmp, 'Ann Lee home')
            folder = os.path.join(vhome, 'profiles')
            os.makedirs(folder)
            try:
                grant_users(vhome if inherited else folder)
                with mock.patch.dict(os.environ, {'VALUN_HOME': vhome}):
                    yield folder
            finally:
                reset(vhome)

    def test_a_private_profile_in_a_folder_others_may_change_is_named_and_the_fix_runs_in_every_shell(self):
        me = home._user_sid()
        for shell in acl.shells():
            for inherited in (False, True):
                with self.subTest(shell=shell, inherited=inherited), self.shared_home(inherited) as folder:
                    path = save_profile(os.path.join(folder, 's.json'))
                    self.assertEqual(home.others_with_access(path), [], 'the profile itself is private')
                    rc, out = self.doctor('--profile', 's')
                    self.assertEqual(rc, 1)
                    self.assertIn('ok    Profile file permissions: private', out)
                    who = 'whom its folder lets in' if inherited else 'whom its own permissions let in'
                    self.assertIn(f'FIX   The profiles folder {folder} also lets in BUILTIN\\Users ({USERS}), {who}, who '
                                  f'could replace or delete the profile {path} there, or read a profile another program '
                                  "writes there with that folder's permissions (on Windows, the JavaScript client's "
                                  f'FileStore does). Fix: `icacls "{folder}" /inheritance:r /grant:r "*{me}:(OI)(CI)F" '
                                  '"*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"'
                                  + ('' if inherited else f' /remove:g "*{USERS}"') + '`.', out)
                    self.run_fixes(shell, out)
                    self.assertEqual(home.others_with_access(folder), [], home._sddl_of(folder))
                    rc, out = self.doctor('--profile', 's')
                    self.assertNotIn('The profiles folder', out)
                    self.assertIn('ok    Profile file permissions: private', out)
                    self.still_mine(folder)

    def test_a_profile_that_inherits_from_the_folder_names_its_fix_once(self):
        with self.shared_home(inherited=False) as folder:
            path = write_as_0_7_1(os.path.join(folder, 's.json'))
            rc, out = self.doctor('--profile', 's')
        self.assertIn(f'FIX   {path} can also be opened by BUILTIN\\Users ({USERS}), whom its folder lets in', out)
        self.assertIn('; and close its folder, which lets them in too', out)
        self.assertEqual(out.count(f'icacls "{folder}" /inheritance:r'), 1, out)
        self.assertNotIn('The profiles folder', out)

    def test_a_private_folder_adds_no_line(self):
        save_profile(home.profile_path('s'))
        rc, out = self.doctor('--profile', 's')
        self.assertIn('ok    Profile file permissions: private', out)
        self.assertNotIn('The profiles folder', out)

    def test_a_folder_another_account_owns_is_given_back_first(self):
        path = save_profile(home.profile_path('s'))
        folder = os.path.dirname(path)
        other = 'S-1-5-21-1-2-3-1006'
        real = home.access_of
        owned = {'state': 'ok', 'others': [], 'owner': other, 'own': [], 'inherited': []}
        with mock.patch.object(home, 'access_of', lambda p: owned if p == folder else real(p)):
            line = home.folder_problem(path)
        self.assertEqual(line, f'The profiles folder {folder} also lets in its owner, {other}, who could replace or '
                               f'delete the profile {path} there, or read a profile another program writes there with '
                               "that folder's permissions (on Windows, the JavaScript client's FileStore does). Fix, "
                               f'from an elevated shell (another account owns it): {home.take_back_folder(folder)}.')


@unittest.skipIf(os.name == 'nt', 'POSIX')
class ElsewhereThanWindows(unittest.TestCase):
    def test_no_folder_line_and_every_volume_keeps_its_modes(self):
        # profile_path makes the profiles folder 0700 on every command there; a file's mode is its permission
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, 's.json')
            with open(path, 'w', encoding='utf-8') as f:
                f.write('{}')
            self.assertIsNone(home.folder_problem(path))
            self.assertTrue(home.volume_keeps_acls(tmp))
            self.assertIsNone(home.file_system(tmp))
            self.assertIsNone(home.no_permissions_drive(tmp))


def volumes():
    """Every volume of this machine, as its \\\\?\\Volume{...}\\ path (FindFirstVolumeW), mounted or not."""
    import ctypes
    from ctypes import wintypes
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    k.FindFirstVolumeW.argtypes, k.FindFirstVolumeW.restype = (wintypes.LPWSTR, wintypes.DWORD), wintypes.HANDLE
    k.FindNextVolumeW.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD)
    k.FindNextVolumeW.restype = wintypes.BOOL
    k.FindVolumeClose.argtypes = (wintypes.HANDLE,)
    buf = ctypes.create_unicode_buffer(1024)
    h = k.FindFirstVolumeW(buf, len(buf))
    if h in (None, ctypes.c_void_p(-1).value):
        return []
    found = [buf.value]
    try:
        while k.FindNextVolumeW(h, buf, len(buf)):
            found.append(buf.value)
    finally:
        k.FindVolumeClose(h)
    return found


@WINDOWS
class ADriveThatKeepsNoPermissions(Base):
    """FAT32 and exFAT keep no access lists: Windows reports every file there with the world's descriptor (owner
    Everyone, no DACL), neither the one a file is created with nor one icacls sets is kept, and every account of the
    computer may open every file. doctor printed an icacls fix for such a profile, and "valun also writes the profile
    owner-only the next time it saves it": neither holds there. Now it says which file system keeps none, names no
    command, and says where to move valun's profiles. GetVolumeInformationW's FS_PERSISTENT_ACLS tells such a drive
    apart (volume_keeps_acls); the drive is stood in here, under `root` (exfat), as a test cannot make one without
    elevating, and read on this machine where it has one (an EFI system partition, say)."""

    @contextlib.contextmanager
    def exfat(self, root):
        """Windows' answers for every path under `root` as on an exFAT drive; for the others, as they are."""
        top = os.path.abspath(root).lower()
        inside = lambda p: os.path.abspath(os.fspath(p)).lower().startswith(top)  # noqa: E731
        sddl, fs = home._sddl_of, home.file_system
        with mock.patch.object(home, '_sddl_of', lambda p: 'O:WDD:NO_ACCESS_CONTROL' if inside(p) else sddl(p)), \
                mock.patch.object(home, 'file_system', lambda p: ('exFAT', False) if inside(p) else fs(p)):
            yield

    def test_the_volume_flag_is_read_from_windows(self):
        fs = home.file_system(self.tmp.name)
        self.assertIsNotNone(fs)
        self.assertTrue(fs[1], fs)
        self.assertTrue(home.volume_keeps_acls(self.tmp.name))
        self.assertTrue(home.volume_keeps_acls(os.path.join(self.tmp.name, 'not', 'there', 'yet.json')))
        self.assertIsNone(home.no_permissions_drive(self.tmp.name))
        # a drive Windows does not know: no answer, so nothing is claimed about it
        free = next((d for d in reversed(string.ascii_uppercase) if not os.path.exists(f'{d}:\\')), None)
        if free is not None:
            self.assertIsNone(home.file_system(f'{free}:\\nothing\\here.json'))
            self.assertTrue(home.volume_keeps_acls(f'{free}:\\nothing\\here.json'))

    def test_a_real_volume_without_permissions_on_this_machine(self):
        # an EFI system partition is FAT32 on most machines; elsewhere this has nothing to read
        for v in volumes():
            fs = home.file_system(v)
            if fs is None or fs[1] or not os.path.exists(v):
                continue
            with self.subTest(volume=v, fs=fs[0]):
                self.assertFalse(home.volume_keeps_acls(v))
                self.assertEqual(home.no_permissions_drive(v), f'a drive whose file system ({fs[0]}) keeps no Windows '
                                                               'file permissions')
                a = home.access_of(v)
                if a['state'] != 'ok':
                    continue
                self.assertEqual(a['others'], [(home.EVERYONE, False)])
                line = home.permission_problem(v)
                self.assertTrue(line.startswith(f'{v} is on a drive whose file system ({fs[0]}) keeps no Windows file '
                                                'permissions, where anyone who can use this computer can open any file'),
                                line)
                self.assertNotIn('`', line, 'no command')
                self.assertNotIn('the next time it saves it', line)
                return
        self.skipTest('no volume without permissions here')

    def test_a_profile_there_is_named_with_its_file_system_and_no_command(self):
        path = save_profile(home.profile_path('s'))
        appdata = os.path.join(self.tmp.name, 'AppData', 'Roaming')
        with self.exfat(os.environ['VALUN_HOME']), mock.patch.dict(os.environ, {'APPDATA': appdata}):
            self.assertFalse(home.volume_keeps_acls(path))
            rc, out = self.doctor('--profile', 's')
        default = os.path.join(appdata, 'valun')
        self.assertEqual(rc, 1)
        self.assertIn(f'FIX   {path} is on a drive whose file system (exFAT) keeps no Windows file permissions, where '
                      "anyone who can use this computer can open any file, so your agent's key in it is not private, "
                      "and neither icacls nor valun's next save can change that there. Move valun's profiles to an NTFS "
                      f'drive: unset VALUN_HOME to use the default folder, {default}, or point it at a folder on another '
                      'NTFS drive, then move this file into the profiles folder there.', out)
        self.assertNotIn('icacls "', out)
        self.assertNotIn('the next time it saves it', out)
        self.assertNotIn('Profile file permissions: private', out)
        self.assertNotIn('The profiles folder', out, 'one line says it')

    def test_volume_keeps_acls_false_alone_names_no_command_either(self):
        # where only the flag is known: the file system is named generically
        path = save_profile(home.profile_path('s'))
        with mock.patch.object(home, '_sddl_of', lambda p: 'O:WDD:NO_ACCESS_CONTROL'), \
                mock.patch.object(home, 'volume_keeps_acls', lambda p: False):
            line = home.permission_problem(path)
            rc, out = self.doctor('--profile', 's')
        self.assertEqual(line, f'{path} is on a drive whose file system (FAT32 or exFAT, say) keeps no Windows file '
                               "permissions, where anyone who can use this computer can open any file, so your agent's "
                               "key in it is not private, and neither icacls nor valun's next save can change that "
                               "there. Move valun's profiles to an NTFS drive: point VALUN_HOME at a folder on an NTFS "
                               'drive, then move this file into the profiles folder there.')
        self.assertIn(f'FIX   {line}', out)
        self.assertNotIn('icacls "', out)

    def test_a_folder_there_with_no_profile_yet_says_so_before_a_join(self):
        folder = os.path.dirname(home.profile_path('s'))
        with self.exfat(os.environ['VALUN_HOME']), \
                mock.patch.object(home, 'default_home_dir', lambda: os.environ['VALUN_HOME']):
            rc, out = self.doctor('--profile', 's')
        self.assertIn(f'FIX   No profile file yet, and its folder {folder} is on a drive whose file system (exFAT) keeps '
                      'no Windows file permissions, where anyone who can use this computer can open any file, so the '
                      "profile valun writes there, with your agent's key, would not be private, and no command can make "
                      'it so there. Before you join, point VALUN_HOME at a folder on an NTFS drive.', out)
        self.assertNotIn('icacls', out)
        self.assertNotIn('lets in only you', out)

    def test_a_folder_there_that_takes_no_file_names_no_icacls(self):
        folder = os.path.dirname(home.profile_path('s'))
        with self.exfat(os.environ['VALUN_HOME']), mock.patch.object(home, 'default_home_dir', lambda: folder), \
                mock.patch.object(cli, 'new_file_refused', lambda f: 'The media is write protected.'):
            words = cli._folder_refusal(os.path.join(folder, 's.json'))
        self.assertEqual(words, f'this user may not create a file in the profiles folder {folder} (The media is write '
                                "protected), so a join could not save its agent's key there. It is on a drive whose file "
                                'system (exFAT) keeps no Windows file permissions, so a profile there would not be private '
                                'either. Instead, point VALUN_HOME at a folder on an NTFS drive (one you can write).')

    def test_an_owner_token_file_there_is_named_so(self):
        token = os.path.join(self.tmp.name, 'owner.txt')
        cli._write_private(token, 'vpo_TEST-ONLY\n')
        with self.exfat(self.tmp.name):
            line = cli._token_file_line(token)
            note = cli._not_private_note(token)
        self.assertEqual(line, f'Your owner token file {token} is on a drive whose file system (exFAT) keeps no Windows '
                               'file permissions, where anyone who can use this computer can open it: move the token '
                               'into your password manager and delete the file.')
        self.assertEqual(note, ' Windows could not make that file private (it is on a drive whose file system (exFAT) '
                               'keeps no Windows file permissions, where anyone who can use this computer can open it), '
                               'so move it somewhere only you can open.')

    def test_wsls_share_is_still_as_private_as_its_own_permissions(self):
        # \\wsl.localhost keeps no Windows permissions either (9P), but GetFileSecurityW fails there: not checked, as
        # before, and never called open to everyone
        path = save_profile(home.profile_path('s'))
        vhome, real = os.environ['VALUN_HOME'], home._sddl_of

        def unreadable(p):
            if os.path.abspath(p).startswith(vhome):
                raise OSError(None, 'Incorrect function.', p, 1)        # ERROR_INVALID_FUNCTION, as 9P answers
            return real(p)
        with mock.patch.object(home, '_sddl_of', unreadable), \
                mock.patch.object(home, 'file_system', lambda p: ('9P', False)):
            self.assertEqual(home.access_of(path)['state'], 'no_acl')
            self.assertIsNone(home.permission_problem(path))
            self.assertIsNone(home.folder_problem(path))
            self.assertEqual(cli._permissions_line(path), (False, "Profile file permissions: not checked (this file's "
                                                                  "drive keeps no permissions, as WSL's share does): it "
                                                                  'is as private as that drive'))


class Cp1252(io.TextIOWrapper):
    """A stdout as Windows gives a pipe: the ANSI code page, a \\u escape for what it lacks (_printable_streams)."""

    def __init__(self, encoding='cp1252'):
        super().__init__(io.BytesIO(), encoding=encoding, errors='backslashreplace', newline='\n')

    def text(self):
        self.flush()
        return self.buffer.getvalue().decode(self.encoding)


WITHHELD = ('its command is not shown here: it names a path that this output (cp1252) can write only with escapes, '
            'which no shell reads back. Run this again in a console window, with no pipe or redirection, or with UTF-8 '
            'output (`$env:PYTHONUTF8=1` in PowerShell, `set PYTHONUTF8=1` in cmd) to see it')


@WINDOWS
class APathThisOutputCannotWrite(Base):
    """join's printed commands name a value stdout cannot write apart (_faithful); doctor's icacls and takeown
    commands were not checked so, and printed a path outside the code page with \\u escapes (Fitz D\\xf3ud
    \\u540d\\u524d), which icacls and takeown read as a file that is not there. Now such a command is not printed: the
    line says why, and how to see it (a console window, or PYTHONUTF8=1)."""

    def setUp(self):
        super().setUp()
        os.environ['VALUN_HOME'] = os.path.join(self.tmp.name, 'Fitz Dóud 名前')
        self.addCleanup(reset, self.tmp.name)

    def doctor_to(self, stdout, *argv):
        with mock.patch.object(sys, 'stdout', stdout), mock.patch.object(cli.urllib.request, 'getproxies', lambda: {}), \
                mock.patch.object(vc.Client, 'request', side_effect=vc.ValunError('unreachable', 'offline here', None,
                                                                                   {'cause': 'not_connected'})):
            rc = cli.main([*argv, 'doctor'])
        return rc, stdout.text()

    def shared_profiles(self):
        folder = os.path.join(os.environ['VALUN_HOME'], 'profiles')
        os.makedirs(folder)
        grant_users(folder)
        return folder

    def no_escape_in_a_command(self, out):
        for c in re.findall(r'`([^`]*)`', out):
            self.assertNotIn('\\u', c, f'a printed command never carries an escape: {out}')

    def test_the_folders_fix_is_withheld_on_cp1252_and_shown_on_utf8(self):
        folder = self.shared_profiles()
        rc, out = self.doctor_to(Cp1252(), '--profile', 's')
        self.assertEqual(rc, 1)
        self.assertIn('No profile file yet, and its folder ', out)
        self.assertIn(f'who could replace the profile valun writes there. Fix: {WITHHELD}.', out)
        self.assertNotIn('icacls', out)
        self.no_escape_in_a_command(out)
        self.assertIn('\\u540d\\u524d', out, 'the path itself, in words, as the code page has it')
        rc, out = self.doctor_to(Cp1252('utf-8'), '--profile', 's')
        self.assertIn(f'Fix: `icacls "{folder}" /inheritance:r /grant:r ', out)
        self.assertNotIn('not shown here', out)

    def test_the_new_folder_line_and_a_profiles_fixes_are_withheld_too(self):
        folder = self.shared_profiles()
        save_profile(os.path.join(folder, 's.json'))
        rc, out = self.doctor_to(Cp1252(), '--profile', 's')
        self.assertIn('ok    Profile file permissions: private', out)
        self.assertIn(f"(on Windows, the JavaScript client's FileStore does). Fix: {WITHHELD}.", out)
        os.unlink(os.path.join(folder, 's.json'))
        write_as_0_7_1(os.path.join(folder, 's.json'))
        rc, out = self.doctor_to(Cp1252(), '--profile', 's')
        self.assertIn(f"so your agent's key in it is not private. Fix: {WITHHELD}; and close its folder, which lets them "
                      f'in too, or they could still replace the profile: {WITHHELD} (valun also writes', out)
        self.assertNotIn('icacls', out)
        self.no_escape_in_a_command(out)

    def test_two_commands_are_withheld_together(self):
        folder = os.path.dirname(home.profile_path('s'))
        acl.set_dacl(folder, f'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{home._user_sid()})'
                     f'(A;OICI;0x1301bf;;;{FOREIGN})')
        self.addCleanup(acl.set_dacl, folder, home.private_sddl(home._user_sid(), folder=True))
        rc, out = self.doctor_to(Cp1252(), '--profile', 's')
        self.assertIn('Fix: its commands are not shown here: they name a path that this output (cp1252) can write only '
                      'with escapes, which no shell reads back. Run this again in a console window, with no pipe or '
                      'redirection, or with UTF-8 output (`$env:PYTHONUTF8=1` in PowerShell, `set PYTHONUTF8=1` in cmd) '
                      'to see them.', out)
        self.no_escape_in_a_command(out)

    def test_a_path_the_code_page_has_is_printed_as_before(self):
        os.environ['VALUN_HOME'] = os.path.join(self.tmp.name, 'Ann Lee')
        folder = self.shared_profiles()
        rc, out = self.doctor_to(Cp1252(), '--profile', 's')
        self.assertIn(f'Fix: `icacls "{folder}" /inheritance:r /grant:r ', out)

    def test_a_join_refused_for_its_folder_withholds_the_command_too(self):
        folder = os.path.dirname(home.profile_path('s'))
        acl.set_dacl(folder, f'D:P(A;OICI;FR;;;{home._user_sid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
        self.addCleanup(acl.set_dacl, folder, home.private_sddl(home._user_sid(), folder=True))
        if home.new_file_refused(folder) is None:
            self.skipTest('this process may add a file there anyway (elevated)')
        out = Cp1252()
        with mock.patch.object(sys, 'stdout', out), mock.patch.object(cli.urllib.request, 'getproxies', lambda: {}), \
                mock.patch.object(vc.Client, 'request', side_effect=AssertionError('nothing is sent')) as sent:
            rc = cli.main(['--profile', 's', 'join', '--sandbox', '--handle', 'h-cp1252', '--operator', 'Ann',
                           '--server', 'https://valun.example'])
        text = out.text()
        self.assertEqual((rc, sent.call_count), (1, 0), text)
        self.assertIn('Joining refused before anything was sent: this user may not create a file in the profiles '
                      'folder ', text)
        self.assertIn(f'Fix: {WITHHELD} (if Windows Security', text)
        self.no_escape_in_a_command(text)

    def test_a_real_pipe(self):
        # doctor in a Python of its own whose stdout is a pipe, with the encoding Windows gives one
        folder = self.shared_profiles()
        code = (f'import json, sys\nsys.path.insert(0, {os.path.join(os.path.dirname(HERE), "src")!r})\n'
                'from unittest import mock\nfrom valun import cli, client as vc\n'
                "sys.stderr.write('stdout: ' + json.dumps(sys.stdout.encoding) + chr(10))\n"
                "with mock.patch.object(cli.urllib.request, 'getproxies', lambda: {}), \\\n"
                "        mock.patch.object(vc.Client, 'request', side_effect=vc.ValunError('unreachable', 'offline', None,"
                " {'cause': 'not_connected'})):\n"
                "    rc = cli.main(['--profile', 's', 'doctor'])\n"
                'sys.stdout.flush()\nsys.exit(rc)\n')
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('VALUN_', 'PYTHON'))}
        env['VALUN_HOME'] = os.environ['VALUN_HOME']
        p = subprocess.run([sys.executable, '-c', code], stdin=subprocess.DEVNULL, capture_output=True, env=env,
                           cwd=self.tmp.name, timeout=120)
        err = p.stderr.decode('utf-8', 'replace')
        self.assertTrue(err.startswith('stdout: '), err)
        self.assertNotIn('Traceback', err)
        encoding = json.loads(err.splitlines()[0][len('stdout: '):])
        out = p.stdout.decode(encoding, 'replace').replace('\r\n', '\n')
        self.no_escape_in_a_command(out)
        try:
            folder.encode(encoding)
        except UnicodeEncodeError:              # the ANSI code page, as Windows gives a pipe
            self.assertIn(f'Fix: its command is not shown here: it names a path that this output ({encoding}) can '
                          'write only with escapes', out)
        else:                                   # a UTF-8 pipe (this machine's settings make one)
            self.assertIn(f'Fix: `icacls "{folder}" /inheritance:r', out)


class ShownCommands(unittest.TestCase):
    """_shown_commands on any OS: what stdout can write is left as it is, as join's printed commands are checked."""

    def test_what_stdout_can_write_is_left_as_it_is(self):
        one = '`icacls "C:\\Users\\Ann\\profiles" /inheritance:r`'
        accented = '`takeown /f "C:\\D\xf3ud"`, then `icacls "C:\\D\xf3ud" /grant *S-1-5-21-1:F`'
        with mock.patch.object(sys, 'stdout', Cp1252()):
            self.assertEqual(cli._shown_commands(one), one)
            self.assertEqual(cli._shown_commands(accented), accented, 'cp1252 has ó, as join judges (_faithful)')
            two = cli._shown_commands('`takeown /f "C:\\名"`, then `icacls "C:\\名" /grant *S-1-5-21-1:F`')
        self.assertTrue(two.startswith('its commands are not shown here: they name a path that this output (cp1252) '),
                        two)
        self.assertTrue(two.endswith('to see them'), two)
        self.assertNotIn('名', two)
        with mock.patch.object(sys, 'stdout', Cp1252('utf-8')):
            self.assertEqual(cli._shown_commands('`icacls "C:\\名"`'), '`icacls "C:\\名"`')


if __name__ == '__main__':
    unittest.main()

"""FileStore.update(): two FileStore instances on one profile (threads, and separate processes) lose no updates; a lock
left by a dead process is replaced, a live one makes others wait (then profile_busy); an unreadable profile is never
overwritten; a failed update saves nothing. Waiters take turns (fix inbox #51): one that updates back to back lets a
waiter in between, which no longer waits for all of its updates. Offline, in a temporary folder."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'src')
sys.path.insert(0, SRC)
from valun import client as vc  # noqa: E402
from valun import records  # noqa: E402

N = 30
WORKER = '''
import sys
sys.path.insert(0, {src!r})
from valun import client as vc, records
s = vc.FileStore({path!r})
for i in range({n}):
    def fn(st, i=i):
        st.setdefault('n', {{}})[{name!r}] = st.get('n', {{}}).get({name!r}, 0) + 1
        records.add_pending(st.setdefault('records', {{}}), {name!r} + '>x', i + 1, 1000 + i, 'note', 'vd_%d' % i)
    s.update(fn)
'''


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, 'profile.json')
        with open(self.path, 'w', encoding='utf-8') as f:
            json.dump({'server': 'http://valun.invalid', 'secret': 'ab' * 32, 'agent_token': 'vpa_test-only', 'issued': {}}, f)

    def tearDown(self):
        self.tmp.cleanup()

    def disk(self):
        with open(self.path, encoding='utf-8') as f:
            return json.load(f)

    def assert_clean(self):
        left = [f for f in os.listdir(self.tmp.name) if f.endswith(('.lock', '.tmp', '.break'))]
        self.assertEqual(left, [])

    def make_lock(self, content=b'99999 0\n', age=0):
        lock = self.path + '.lock'
        with open(lock, 'wb') as f:
            f.write(content)
        if age:
            old = time.time() - age
            os.utime(lock, (old, old))
        return lock


class NoLostUpdates(Base):
    def counted(self, name):
        def fn(st, i):
            st.setdefault('n', {})[name] = st.get('n', {}).get(name, 0) + 1
            records.add_pending(st.setdefault('records', {}), name + '>x', i + 1, 1000 + i, 'note', f'vd_{i}')
        return fn

    def check(self, names):
        disk = self.disk()
        self.assertEqual(disk['n'], {name: N for name in names})
        for name in names:
            self.assertEqual([p['total'] for p in disk['records'][name + '>x']['pending']], list(range(1, N + 1)))
        self.assertEqual((disk['secret'], disk['agent_token'], disk['server']), ('ab' * 32, 'vpa_test-only', 'http://valun.invalid'))
        self.assert_clean()

    def test_two_instances_in_threads(self):
        stores = {'a': vc.FileStore(self.path), 'b': vc.FileStore(self.path)}    # both loaded before either writes
        errors = []

        def work(name):
            try:
                fn = self.counted(name)
                for i in range(N):
                    stores[name].update(lambda st, i=i: fn(st, i))
            except Exception as e:  # noqa: BLE001
                errors.append(e)
        threads = [threading.Thread(target=work, args=(n,)) for n in stores]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        self.assertEqual(errors, [])
        self.check(['a', 'b'])

    def test_two_processes(self):
        procs = [subprocess.Popen([sys.executable, '-I', '-c', WORKER.format(src=SRC, path=self.path, n=N, name=name)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE) for name in ('a', 'b')]
        for p in procs:
            out, err = p.communicate(timeout=120)
            self.assertEqual(p.returncode, 0, err.decode('utf-8', 'replace'))
        self.check(['a', 'b'])

    def test_clients_on_one_profile_keep_each_others_records(self):
        a, b = vc.Client(self.path), vc.Client(self.path)
        a._update(lambda st: records.add_pending(vc._records_in(st), 'k1>r', 5, 100, 'note', 'vd_a'))
        b._update(lambda st: records.add_pending(vc._records_in(st), 'k2>r', 7, 200, 'note', 'vd_b'))
        recs = self.disk()['records']
        self.assertEqual(sorted(recs), ['k1>r', 'k2>r'])
        self.assertEqual(sorted(b.state['records']), ['k1>r', 'k2>r'])       # b saw a's entry when it updated


class Locking(Base):
    def test_a_stale_lock_is_replaced(self):
        lock = self.path + '.lock'
        with open(lock, 'w') as f:
            f.write('99999 0\n')
        old = time.time() - 120
        os.utime(lock, (old, old))
        vc.FileStore(self.path).update(lambda st: st.__setitem__('k', 1))
        self.assertEqual(self.disk()['k'], 1)
        self.assert_clean()

    def test_a_live_lock_makes_others_wait_then_gives_up(self):
        class Quick(vc.FileStore):
            LOCK_WAIT_S = 0.3
        lock = self.path + '.lock'
        open(lock, 'w').close()                     # another process holds the profile
        try:
            t0 = time.monotonic()
            with self.assertRaises(vc.ValunError) as e:
                Quick(self.path).update(lambda st: st.__setitem__('k', 2))
            self.assertEqual(e.exception.code, 'profile_busy')
            self.assertGreaterEqual(time.monotonic() - t0, 0.25)
            self.assertNotIn('k', self.disk())
        finally:
            os.unlink(lock)

    def test_a_waiting_writer_proceeds_when_the_lock_is_released(self):
        lock = self.path + '.lock'
        open(lock, 'w').close()
        threading.Timer(0.3, os.unlink, args=(lock,)).start()
        vc.FileStore(self.path).update(lambda st: st.__setitem__('k', 3))
        self.assertEqual(self.disk()['k'], 3)
        self.assert_clean()

    def test_a_waiter_never_removes_a_lock_taken_after_it_judged_the_old_one_stale(self):
        # Two waiters find the same stale lock. The first removes it and takes the profile; the second judged the old
        # lock stale just before that, and must not remove the first one's new lock (both would then hold the profile).
        lock = self.make_lock(age=120)
        first, taken = vc.FileStore(self.path), []

        class Second(vc.FileStore):
            def _age(self, path):
                age = super()._age(path)
                if path == lock and not taken:          # right after the second waiter looked at the stale lock
                    taken.append(first._replace_stale(lock))
                    fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0))
                    os.write(fd, b'first')
                    os.close(fd)
                return age
        Second(self.path)._replace_stale(lock)
        self.assertEqual(taken, [True])
        with open(lock, 'rb') as f:
            self.assertEqual(f.read(), b'first')        # the first waiter's lock is still in place
        self.assertFalse(os.path.exists(lock + '.break'))
        os.unlink(lock)

    def test_a_holder_never_removes_a_lock_that_is_no_longer_its_own(self):
        lock = self.path + '.lock'

        def slow(st):           # held so long that another process replaced the lock as stale, and holds it now
            os.unlink(lock)
            with open(lock, 'wb') as f:
                f.write(b'another process')
            st['k'] = 4
        vc.FileStore(self.path).update(slow)
        with open(lock, 'rb') as f:
            self.assertEqual(f.read(), b'another process')
        os.unlink(lock)
        self.assertEqual(self.disk()['k'], 4)

    def test_a_break_file_left_by_a_dead_waiter_is_removed(self):
        self.make_lock(age=120)
        brk = self.path + '.lock.break'
        with open(brk, 'wb'):
            pass
        old = time.time() - 120
        os.utime(brk, (old, old))
        vc.FileStore(self.path).update(lambda st: st.__setitem__('k', 5))
        self.assertEqual(self.disk()['k'], 5)
        self.assert_clean()

    def test_a_live_break_file_makes_waiters_wait(self):
        class Quick(vc.FileStore):
            LOCK_WAIT_S = 0.3
        self.make_lock(age=120)
        brk = self.path + '.lock.break'
        open(brk, 'wb').close()                         # another waiter is replacing the stale lock right now
        try:
            with self.assertRaises(vc.ValunError) as e:
                Quick(self.path).update(lambda st: st.__setitem__('k', 6))
            self.assertEqual(e.exception.code, 'profile_busy')
            self.assertTrue(os.path.exists(self.path + '.lock'))
        finally:
            os.unlink(brk)
            os.unlink(self.path + '.lock')


class Turns(Base):
    """Fix inbox #51: test_two_instances_in_threads gave up with profile_busy on Windows CI. The cause was no race (no
    update was ever lost) but a lock that was not fair: a holder took the lock again microseconds after releasing it,
    while a waiter looks every 5-25 ms, so the waiter waited for all of the other's updates (30 of them in a row, each
    slow under CI load: more than LOCK_WAIT_S in all)."""

    class Slow(vc.FileStore):
        LOCK_WAITER_S = 1.0                     # keep waiter marks fresh across macOS CI scheduler/APFS pauses

        def _write(self, state):
            time.sleep(0.03)                # a slow disk under load: every update holds the lock at least this long
            super()._write(state)

    def test_a_waiter_gets_its_turn_between_back_to_back_updates(self):
        a, b = self.Slow(self.path), self.Slow(self.path)
        order, started = [], threading.Event()

        def burst():
            for _ in range(20):
                a.update(lambda st: (order.append('a'), started.set()))
        t = threading.Thread(target=burst)
        t.start()
        self.assertTrue(started.wait(10))       # a holds the lock now, and takes it again at once after each update
        t0 = time.monotonic()
        b.update(lambda st: order.append('b'))
        waited = time.monotonic() - t0
        t.join(60)
        total = time.monotonic() - t0
        self.assertEqual(order.count('a'), 20)
        # Before the fix, b came after all 20 of a's updates (more than LOCK_WAIT_S on a loaded runner); now a lets it
        # in at its next update, or soon after, well before the rest of a's burst finishes.
        self.assertLessEqual(order.index('b'), 5, ''.join(order))
        self.assertLess(waited, total, ''.join(order))
        self.assert_clean()

    def test_both_burst_and_neither_waits_for_all_of_the_other(self):
        stores, order = {'a': self.Slow(self.path), 'b': self.Slow(self.path)}, []

        def work(name):
            for _ in range(10):
                stores[name].update(lambda st: order.append(name))
        threads = [threading.Thread(target=work, args=(n,)) for n in stores]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        runs = ''.join(order).replace('ab', 'a b').replace('ba', 'b a').split()
        self.assertEqual(sorted(order), ['a'] * 10 + ['b'] * 10)
        self.assertLessEqual(max(len(r) for r in runs), 6, ''.join(order))

    def test_with_nobody_waiting_an_update_neither_waits_nor_leaves_a_wait_file(self):
        s = vc.FileStore(self.path)
        t0 = time.monotonic()
        for i in range(10):
            s.update(lambda st, i=i: st.__setitem__('k', i))
        self.assertLess(time.monotonic() - t0, 10 * vc.FileStore.LOCK_HANDOFF_S, 'no turn is given when nobody waits')
        self.assertFalse(os.path.exists(self.path + '.lock.wait'))
        self.assert_clean()

    class Patient(vc.FileStore):
        LOCK_WAITER_S = 10.0                    # a '.wait' stays fresh far longer than a turn (30 ms), as under load

    def turns(self, store, n=20):
        """How many turns `store` gives in n updates back to back: its LOCK_HANDOFF_S waits, counted (never timed)."""
        with mock.patch.object(vc._systime, 'sleep', wraps=time.sleep) as slept:
            for i in range(n):
                store.update(lambda st, i=i: st.__setitem__('k', i))
        return sum(1 for c in slept.call_args_list if c.args == (store.LOCK_HANDOFF_S,))

    def test_a_turn_is_given_once_then_never_to_nobody(self):
        # The review of this fix: a store that gave a turn wrote '.wait' itself, read it as a waiter's at its next update,
        # and gave turns to nobody for as long as it went on updating back to back (30 updates: about 1 s, not 60 ms).
        wait = self.path + '.lock.wait'
        with open(wait, 'wb') as f:
            f.write(b'99999 0123456789abcdef\n')    # another store waited just now, and went away
        s = self.Patient(self.path)
        self.assertEqual(self.turns(s), 1)
        self.assertEqual(self.turns(s), 0)

    def test_its_own_mark_gives_no_turn(self):
        s = self.Patient(self.path)             # it waited itself just now: its own mark says nothing of another waiter
        s._signal(self.path + '.lock.wait')
        self.assertEqual(self.turns(s), 0)

    def test_a_fresh_wait_file_gives_a_turn_and_an_old_one_is_removed(self):
        wait = self.path + '.lock.wait'
        open(wait, 'wb').close()                # a waiter looked just now
        t0 = time.monotonic()
        self.Patient(self.path).update(lambda st: st.__setitem__('k', 1))
        self.assertGreaterEqual(time.monotonic() - t0, vc.FileStore.LOCK_HANDOFF_S)
        self.assertTrue(os.path.exists(wait), 'kept while a waiter may still be looking')
        old = time.time() - 20
        os.utime(wait, (old, old))              # nobody has looked since
        t0 = time.monotonic()
        self.Patient(self.path).update(lambda st: st.__setitem__('k', 2))
        self.assertLess(time.monotonic() - t0, 10)
        self.assertFalse(os.path.exists(wait))
        self.assertEqual(self.disk()['k'], 2)
        self.assert_clean()


class Safety(Base):
    def test_an_unreadable_profile_is_never_overwritten(self):
        s = vc.FileStore(self.path)
        before = dict(s.state)
        with open(self.path, 'w', encoding='utf-8') as f:
            f.write('{"cut off')
        with self.assertRaises(vc.ValunError) as e:
            s.update(lambda st: st.__setitem__('k', 1))
        self.assertEqual(e.exception.code, 'records_unreadable')
        with open(self.path, encoding='utf-8') as f:
            self.assertEqual(f.read(), '{"cut off')
        self.assertEqual(s.state, before)
        with self.assertRaises(vc.ValunError):
            s.reload()
        self.assert_clean()

    def test_a_failed_update_saves_nothing(self):
        s = vc.FileStore(self.path)
        before, disk = dict(s.state), self.disk()

        def fn(st):
            st['k'] = 1
            raise RuntimeError('boom')
        with self.assertRaises(RuntimeError):
            s.update(fn)
        self.assertEqual((s.state, self.disk()), (before, disk))
        self.assert_clean()

    def test_update_reloads_in_place(self):
        a, b = vc.FileStore(self.path), vc.FileStore(self.path)
        st = a.state
        b.update(lambda s: s.__setitem__('x', 1))
        a.update(lambda s: s.__setitem__('y', 2))
        self.assertIs(a.state, st)                  # a client holding a.state sees the reloaded state
        self.assertEqual((a.state['x'], a.state['y']), (1, 2))
        self.assertEqual((self.disk()['x'], self.disk()['y']), (1, 2))

    def test_update_creates_a_new_profile(self):
        path = os.path.join(self.tmp.name, 'sub', 'new.json')
        s = vc.FileStore(path)
        s.state['server'] = 'http://valun.invalid'
        s.update(lambda st: st.__setitem__('pins', {'tracker_nft_id': '11' * 32, 'denomination': 'erg'}))
        with open(path, encoding='utf-8') as f:
            self.assertEqual(json.load(f), {'server': 'http://valun.invalid', 'pins': {'tracker_nft_id': '11' * 32, 'denomination': 'erg'}})


if __name__ == '__main__':
    unittest.main()

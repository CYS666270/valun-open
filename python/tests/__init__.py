"""Valun client test suite (importable for unittest discovery with ``-t python``)."""
import os

# The suite runs as in a fresh shell, whatever the one that runs it sets: no server of its own (VALUN_SERVER) and no
# opt-in to refuse the default server (VALUN_REQUIRE_SERVER, fix inbox #156). A test that needs either sets it itself.
for _name in ('VALUN_SERVER', 'VALUN_REQUIRE_SERVER'):
    os.environ.pop(_name, None)

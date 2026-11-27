"""Keep import-time app construction out of the user's actual data directory."""
import os
import tempfile

_data = tempfile.TemporaryDirectory(prefix="myrj-tests-")
os.environ["MYRJ_DATA_DIR"] = _data.name

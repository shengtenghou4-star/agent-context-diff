from pathlib import Path
import shutil,sys
base=Path(__file__).resolve().parents[1]
dest=Path(sys.argv[1])
files={'.hf/index.html': 'index.html', 'examples/worktree/worktree.gif': 'examples/worktree/worktree.gif', '.hf/README.md': 'README.md'}
for src,name in files.items():
    path=base/src
    assert path.is_file() and not path.is_symlink()
    target=dest/name
    target.parent.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(path,target)
assert (dest/'index.html').stat().st_size>500

"""Face calibration selection and statistics; pure Python, no torch."""
from pathlib import Path

import pytest
from experiments import face_calibration as fc
from experiments.calibration_core import sigmoid

INDEX = '''video_id,method,label,split,path
004,,0,val,real/004.mp4
982,,0,val,real/982.mp4
023,,0,val,real/023.mp4
004_982,Deepfakes,1,val,Deepfakes/004_982.mp4
982_004,Face2Face,1,val,Face2Face/982_004.mp4
023_923,FaceSwap,1,val,FaceSwap/023_923.mp4
000,,0,train,real/000.mp4
001_870,Deepfakes,1,test,Deepfakes/001_870.mp4
'''


def test_reads_only_the_validation_split_with_connected_source_groups():
    rows = fc.read_index(INDEX)
    assert {r['video_id'] for r in rows} == {'004', '982', '023', '004_982', '982_004', '023_923'}
    groups = {r['video_id']: r['group'] for r in rows}
    assert groups['004'] == groups['982'] == groups['004_982'] == groups['982_004']
    assert groups['023'] == groups['023_923'] != groups['004']
    assert {r['id'] for r in rows if r['label'] == 0} == {'original/004', 'original/982', 'original/023'}
    with pytest.raises(ValueError, match='columns'):
        fc.read_index('a,b\n1,2\n')


def test_frame_sampling_matches_the_app():
    source = (Path(__file__).resolve().parents[1]/'deeptrace/media.py').read_text()
    assert '"-vf", f"fps=1/{interval}"' in source and '"-frames:v", str(max_frames)' in source
    assert '"-pix_fmt", "yuvj420p", "-q:v", "2"' in source
    from deeptrace.config import Settings
    defaults = Settings()
    assert (defaults.frame_interval_seconds, defaults.max_frames) == (fc.FRAME_INTERVAL_SECONDS, fc.MAX_FRAMES)
    assert fc.FFMPEG_FRAME_ARGS == ['-vf', 'fps=1/1', '-frames:v', '120', '-pix_fmt', 'yuvj420p', '-q:v', '2']


def test_file_statistics_follow_the_app_mean_and_any_frame_rule():
    stats = fc.file_statistics([{'fake_probability': .2}, {'fake_probability': .9}])
    assert sigmoid(stats['z_mean']) == pytest.approx(.55)
    assert sigmoid(stats['z_max']) == pytest.approx(.9) and sigmoid(stats['z_first']) == pytest.approx(.2)
    assert stats['z_top10'] == stats['z_max']  # top decile of two frames is the highest frame


def test_smoke_selection_spans_every_method():
    rows = fc.read_index(INDEX)
    assert {r['method'] for r in fc.smoke_rows(rows)} == {'original', 'Deepfakes', 'Face2Face', 'FaceSwap'}

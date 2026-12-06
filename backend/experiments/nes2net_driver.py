"""Score clips with the app's Nes2Net runner inside its own Python 3.8 + fairseq environment.

Run by `itw_eval.start_nes2net` (not imported by the kernel's Python). Resumable: one JSON line per
clip; failures are recorded, never replaced by a placeholder score. The model loads once (the
runner's `cached`), so this is the runner's exact preprocessing in a warm process.
"""
import argparse
import json
from pathlib import Path
import sys
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('runtime', 'rows', 'out', 'repo', 'weights', 'xlsr'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--device', default='cuda')
    args = parser.parse_args()
    sys.path.insert(0, str(args.runtime.resolve()/'backend/scripts/inference'))
    import nes2net
    rows = json.loads(args.rows.read_text())
    done = set()
    if args.out.exists():
        done = {json.loads(line)['id'] for line in args.out.read_text().splitlines() if line.strip()}
    todo = [r for r in rows if r['id'] not in done]
    print(f'nes2net: {len(done)} done, {len(todo)} to score', flush=True)
    started, errors = time.time(), 0
    with args.out.open('a') as stream:
        for index, row in enumerate(todo, 1):
            record = {k: row[k] for k in ('id', 'speaker', 'label')}
            try:
                payload = nes2net.main(['--repo', str(args.repo), '--weights', str(args.weights), '--xlsr', str(args.xlsr),
                                        '--audio', row['audio'], '--device', args.device, '--test-mode', '4s'])
                record.update(status='ok', model_version=payload['model_version'], checkpoint=payload['checkpoint'],
                              fake_probability=payload['fake_probability'], logits=payload['logits'])
            except Exception as exc:
                errors += 1
                record.update(status='error', error=f'{type(exc).__name__}: {exc}'[:500])
            stream.write(json.dumps(record, allow_nan=False) + '\n')
            stream.flush()
            if index % 1000 == 0:
                print(f'nes2net: {index}/{len(todo)} ({index/(time.time()-started):.1f}/s, {errors} errors)', flush=True)
    print(f'nes2net: finished, {errors} errors this session', flush=True)


if __name__ == '__main__':
    main()

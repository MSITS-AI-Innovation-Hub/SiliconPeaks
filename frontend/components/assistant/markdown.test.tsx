import {afterEach, expect, it} from 'vitest';
import {cleanup, render, screen} from '@testing-library/react';
import {Markdown, safeHref} from './markdown';

afterEach(cleanup);

it('renders headings, emphasis, inline code, lists and code blocks', () => {
  const {container} = render(<Markdown text={[
    '## Findings',
    'The **video** model flagged *two* spans; see `f-1`.',
    '',
    '- First span',
    '  - nested detail',
    '- Second span',
    '',
    '2. two',
    '3. three',
    '',
    '```json',
    '{"score": 0.81}',
    '```',
  ].join('\n')}/>);
  expect(screen.getByRole('heading', {name: 'Findings'})).toBeTruthy();
  expect(container.querySelector('strong')?.textContent).toBe('video');
  expect(container.querySelector('em')?.textContent).toBe('two');
  expect(container.querySelector('p code')?.textContent).toBe('f-1');
  expect(container.querySelectorAll('ul > li')).toHaveLength(3);
  expect(container.querySelector('ul ul li')?.textContent).toBe('nested detail');
  expect(container.querySelector('ol')?.getAttribute('start')).toBe('2');
  expect(container.querySelector('pre code')?.textContent).toBe('{"score": 0.81}');
});

it('renders tables with alignment', () => {
  render(<Markdown text={'| Model | Score |\n| :-- | --: |\n| AASIST | 0.62 |\n| B4 | 0.81 |'}/>);
  expect(screen.getAllByRole('row')).toHaveLength(3);
  expect(screen.getByRole('cell', {name: '0.62'}).style.textAlign).toBe('right');
});

it('keeps links safe and never injects markup', () => {
  const {container} = render(<Markdown text={'[docs](https://example.com) [bad](javascript:alert(1)) [case](/analyses/1) <img src=x onerror=alert(1)>'}/>);
  const links = screen.getAllByRole('link');
  expect(links.map(link => link.getAttribute('href'))).toEqual(['https://example.com', '/analyses/1']);
  expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(safeHref('//evil.example')).toBeNull();
});

it('renders an unterminated code fence while an answer is still arriving', () => {
  const {container} = render(<Markdown text={'```\npartial'}/>);
  expect(container.querySelector('pre')?.textContent).toBe('partial');
});

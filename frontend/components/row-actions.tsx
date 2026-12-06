import Link from 'next/link';

const PENCIL = 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4';
const TRASH = 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3';

function Glyph({path}: {path: string}) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={path}/></svg>;
}

/** Icon-only edit control for list rows. `label` is the accessible name and tooltip. */
export function EditAction({label, href, onClick}: {label: string; href?: string; onClick?: () => void}) {
  return href
    ? <Link className="row-icon-button" href={href} aria-label={label} title={label}><Glyph path={PENCIL}/></Link>
    : <button type="button" className="row-icon-button" aria-label={label} title={label} onClick={onClick}><Glyph path={PENCIL}/></button>;
}

/** Icon-only delete control for list rows; red on hover. */
export function DeleteAction({label, onClick}: {label: string; onClick: () => void}) {
  return <button type="button" className="row-icon-button danger" aria-label={label} title={label} onClick={onClick}><Glyph path={TRASH}/></button>;
}

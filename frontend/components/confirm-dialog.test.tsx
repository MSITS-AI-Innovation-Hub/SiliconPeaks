import {expect,it} from 'vitest';
import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {ConfirmProvider,useConfirm} from './confirm-dialog';

function Probe({onAnswer}:{onAnswer:(value:boolean)=>void}){
  const confirm=useConfirm();
  return <button onClick={()=>void confirm({title:'Delete report?',message:'Gone for good.'}).then(onAnswer)}>Remove</button>;
}

it('asks in an in-app dialog and resolves with the choice', async () => {
  const answers:boolean[]=[];
  render(<ConfirmProvider><Probe onAnswer={value=>answers.push(value)}/></ConfirmProvider>);
  fireEvent.click(screen.getByText('Remove'));
  const dialog=screen.getByRole('alertdialog',{name:'Delete report?'});
  expect(dialog.textContent).toContain('Gone for good.');
  expect(document.activeElement).toBe(screen.getByRole('button',{name:'Cancel'}));
  fireEvent.click(screen.getByRole('button',{name:'Delete'}));
  await waitFor(()=>expect(answers).toEqual([true]));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  fireEvent.click(screen.getByText('Remove'));
  fireEvent.keyDown(document,{key:'Escape'});
  await waitFor(()=>expect(answers).toEqual([true,false]));
});

'use client';
import {useEffect} from 'react';
import {useRouter} from 'next/navigation';

/** Moved into the admin console. */
export default function Moved() {
  const router = useRouter();
  useEffect(() => { router.replace('/admin/?tab=people'); }, [router]);
  return <main className="route-gate">Opening admin console…</main>;
}

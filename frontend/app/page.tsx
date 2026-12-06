'use client';
import Link from 'next/link';
import Image from 'next/image';
import {SiteHeader} from '../components/header';
import {SiteFooter} from '../components/footer';
import {SignalConvergence} from '../components/trace/signal-convergence';

const team = [
  {photo: '/team/dol-raj-bashyal.png', name: 'Dol Raj Bashyal', role: 'Application & Cloud', focus: 'Full-stack systems, cloud, and security.', github: 'https://github.com/dols30'},
  {photo: '/team/krish-karki.png', name: 'Krish Karki', role: 'Audio & Evaluation', focus: 'Audio models, data, and evaluation.', github: 'https://github.com/Kirishdai'},
  {photo: '/team/tarbi-pyakurel.png', name: 'Tarbi Pyakurel', role: 'Video & ML', focus: 'Video models, preprocessing, and evaluation.', github: 'https://github.com/tarbipyakurel21'},
];

export default function Home() {
  return <div className="app-shell marketing-shell home-shell">
    <a className="skip-link" href="#main">Skip to content</a>
    <SiteHeader />
    <main id="main" className="home-page">
      <section className="container home-intro" aria-labelledby="home-title">
        <div className="home-copy">
          <h1 id="home-title">Media screening<br />for investigators</h1>
          <p>Review audio, video and image for signs of synthetic manipulation, then create a forensic report.</p>
          <div className="home-actions">
            {/* Signed out, /detector redirects to sign-in (straight to Cognito when it is configured). */}
            <Link className="primary-link" href="/detector">Start an analysis</Link>
            <a className="home-example-link" href="#workflow-title">How it works</a>
          </div>
        </div>
        <section className="trace home-signal" data-motion="normal" aria-label="Illustrative detector results, not a real analysis">
          <SignalConvergence states={{synthetic: 'done', face: 'done', audio: 'done'}} showReadouts={false} animateFlow example href="/detector" />
        </section>
        <a className="home-scroll-cue" href="#workflow-title" aria-label="Scroll to the workflow">
          <svg viewBox="0 0 32 44" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="8" y="2" width="16" height="27" rx="8"/>
            <path className="home-scroll-wheel" d="M16 8v5"/>
            <path d="m11 35 5 4 5-4"/>
          </svg>
        </a>
      </section>
      <section className="home-workflow" aria-labelledby="workflow-title">
        <div className="container">
          <h2 id="workflow-title" className="home-section-title">From screening to report.</h2>
          <ol>
            <li><h3>Upload media</h3><p>Use a public or synthesized audio, video, or image file. Supported recordings include MP4, MOV, AVI, MP3, WAV, and M4A.</p></li>
            <li><h3>Examine the findings</h3><p>Play the recording, inspect individual model results, and record your assessment.</p></li>
            <li><h3>Prepare the forensic report</h3><p>Add your observations and create the forensic report. You can recreate it later from Reports.</p></li>
          </ol>
        </div>
      </section>
      <section className="home-about" aria-labelledby="about-title">
        <div className="container about-hero">
          <div className="about-copy">
            <p className="about-affiliation">University of Southern Mississippi</p>
          </div>
          <div className="about-orbit">
            <Image className="about-everest" src="/mt-everest-cutout.png" alt="Mount Everest at twilight" fill sizes="(max-width: 700px) 100vw, (max-width: 1440px) 58vw, 960px" />
          </div>
        </div>
        <div className="container team-section" aria-labelledby="team-title">
          <header className="team-heading"><h2 id="team-title">The team behind DeepTrace</h2></header>
          <div className="team-grid">
            {team.map(member => <article className="team-card" key={member.name}>
              <div className="team-avatar" aria-hidden="true"><Image src={member.photo} alt="" fill sizes="120px" /></div>
              <div className="team-card-copy"><span>{member.role}</span><h3>{member.name}</h3></div>
              <p>{member.focus}</p>
              <Link href={member.github} target="_blank" rel="noopener noreferrer" aria-label={`${member.name} on GitHub`}>GitHub <span aria-hidden="true">↗</span></Link>
            </article>)}
          </div>
        </div>
        <div className="container about-note" aria-labelledby="about-review-title">
          <h2 id="about-review-title">Human review comes first</h2>
        </div>
      </section>
    </main>
    <SiteFooter />
  </div>;
}

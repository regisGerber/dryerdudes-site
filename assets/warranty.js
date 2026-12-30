(() => {
  const element = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const job = element('job');
  const email = element('email');
  const fields = element('fields');
  const form = element('warrantyForm');
  const message = element('message');
  const button = element('submit');
  const terms = element('terms');

  // Keep links in old confirmations useful without an automatic database lookup.
  job.value = params.get('job_ref') || params.get('jobRef') || params.get('job') || params.get('ref') || '';
  email.value = params.get('email') || '';
  if (location.search) history.replaceState(null, '', location.pathname + location.hash);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (fields.disabled || !form.reportValidity()) return;
    const reference = job.value.trim().replace(/\s+/g, '').toUpperCase();
    const issue = element('issue').value.trim();
    if (!/^(?:DD-?)?\d{6}$/.test(reference)) {
      message.textContent = 'Enter the six digits from your job number, such as DD-123456.';
      job.focus();
      return;
    }
    if (!issue || !terms.checked) {
      message.textContent = 'Please describe the issue and acknowledge the warranty terms.';
      return;
    }

    const question = [
      'WARRANTY REVIEW REQUEST',
      'Customer says the issue may have returned.',
      'What is happening now:\n' + issue,
      'Customer acknowledged: If this is not the same repaired issue, they are responsible for the service visit and any needed parts.'
    ].join('\n\n');
    const body = {
      job_ref: 'DD-' + reference.slice(-6), email: email.value.trim(),
      topic: 'other', question, predicted_answer_key: 'warranty'
    };
    fields.disabled = true;
    button.textContent = 'Sending…';
    message.textContent = '';
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (response.status === 404) {
        message.textContent = 'We couldn’t match that job number and email. Check your original confirmation or email us for help.';
        return;
      }
      if (!response.ok || !(await response.json()).ok) throw new Error();
      form.reset();
      form.hidden = true;
      element('confirmation').hidden = false;
      element('confirmation').focus();
    } catch {
      message.textContent = 'We couldn’t confirm receipt. Please email us with your job number so we can check.';
    } finally {
      fields.disabled = form.hidden;
      button.textContent = 'Send warranty request';
    }
  });
  fields.disabled = false;
})();

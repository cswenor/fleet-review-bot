# Fleet Review Bot operating rules

## Threat model

Fleet Review Bot's independent review guards against honest mistakes and normal
concurrency, not deliberate bypass. List findings that require a malicious or
deliberately racing actor under “Out of threat model”; they do not block. An error
or unhealthy status can be acceptable; a false pass is not.

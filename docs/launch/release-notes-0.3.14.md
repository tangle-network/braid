# Braid 0.3.14 release notes

Braid includes newer Agent Eval trace-analysis fixes. The managed Python
bridge uses the matching Eval release and continues to run DSPy 3.5.0 in
both Braid and `tangle graph analyze`.

The promotion gate refuses a candidate when any family it shares with the
active profile falls. A family falls when, on the tasks both profiles
finished, the candidate fails at least two more the active profile passed
than it passes the active profile failed. One flipped task is within run
noise, because each task replays once. The refusal names the family, both
counts, and the rule.

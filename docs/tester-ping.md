# Tester ping

With `enable_tester_ping` on, adding the `RFT` label to an open pull request makes the bot post one comment that mentions the testers of the labels on that pull request. `tester_ping_label` sets another trigger label.

The bot reads `.github/testers` from the repository's default branch, so there is one list for all branches and a pull request cannot change who it pings. A line is a label, a colon and one or more GitHub logins. `#` starts a comment:

```
target/x86: foo bar   # x86/64: generic PC
target/mediatek: baz  # filogic: mt6000
core packages: foo
```

*   The label has to match a label on the pull request exactly, except for case. Other lines are skipped.
*   A label that contains `#` cannot be used.
*   A line without a colon and a login GitHub would not accept, such as `org/team`, are ignored and named in the Worker log.

Each tester is pinged once per pull request, and the author never. Adding the trigger label again only reaches testers of labels added since. Labels added by bots do not trigger a ping.

## Limits

*   Only the labels on the pull request when the trigger label is added count. One opened with `RFT` already set does not have its labels from `.github/labeler.yml` yet, so remove `RFT` and add it again.
*   Removing and adding the trigger label within a few seconds can post the same ping twice.
*   A pull request with 1000 comments or more gets no ping, because the bot cannot tell who was pinged already.

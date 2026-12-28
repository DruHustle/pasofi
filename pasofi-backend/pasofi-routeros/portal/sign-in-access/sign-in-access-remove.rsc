# Undo sign-in-access-add.rsc. Removes only the entries with its comment.
{
:local tag "PasoFi: sign-in after the free time"
/ip dns static remove [find where comment=$tag]
:put ("Done: " . [:len [/ip dns static find where comment=$tag]] . " sign-in names left")
}

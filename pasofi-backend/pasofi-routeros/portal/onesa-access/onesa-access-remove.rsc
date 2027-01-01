# Undo onesa-access-add.rsc and onesa-access-add-others.rsc. Removes only the entries
# with their two comments; the sign-in entries stay.
{
:local tags {"PasoFi: own site without a bundle";"PasoFi: Onesa sites without a bundle"}
:foreach tag in=$tags do={ /ip dns static remove [find where comment=$tag]; :put ("Done: " . [:len [/ip dns static find where comment=$tag]] . " entries left, " . $tag) }
}
